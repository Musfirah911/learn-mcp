# Step 10 widgets plan, copied from step 09 (MCP Apps, React, standard ext-apps only)

Approved plan. Later prompts (widget build, OrdersTable, SalesChart, OrderForm) follow it.

## Context
Step 09 adds MCP Apps widgets to the step 8 sales server: an orders table, a sales chart and an order-entry form. They must work in Claude and ChatGPT, so they use only `@modelcontextprotocol/ext-apps` (v2.0.4, which takes SDK v2 `@modelcontextprotocol/server` as a peer). There is no `window.openai` and nothing written for one host only.

## Widgets and tools
| Widget | Tool | Data source | Widget → server |
|---|---|---|---|
| OrdersTable | `list_orders` (existing, read-only) | `structuredContent` of the result | `callServerTool("list_orders", {next page})` for paging |
| SalesChart | `get_sales_summary` (existing, read-only) | `structuredContent` (rows + totals) | regroup via `callServerTool("get_sales_summary", …)` |
| OrderForm | **new** `open_order_form` (read-only: returns the company's customers and products to pick from) | `structuredContent` | submit → `callServerTool("create_order", …)`, then `sendMessage` a one-line summary to the chat |

- `create_order` stays a normal tool with no widget: calling it saves an order, so it can't also be the tool that opens the form.
- Every tool keeps its text summary. Hosts without MCP Apps support, and MCP Inspector, show that text, so nothing breaks there.
- The SalesChart is drawn as hand-written SVG, with no chart library, to keep the bundle small.

## Server changes
- `src/tenant/tool.ts`: add an optional `ui: { resourceUri }` to `TenantToolConfig`. When it is set, register the tool with ext-apps' `registerAppTool` (which sets `_meta.ui.resourceUri` and the older `ui/resourceUri` key that some hosts still read) instead of `server.registerTool`. Tools still go only through `registerTenantTool`, so the tenant checks and the per-call log line stay.
- `src/widgets/resources.ts`: `registerWidgetResources(server)` registers `ui://stockroom/orders-table.html`, `sales-chart.html` and `order-form.html` with `registerAppResource` and `RESOURCE_MIME_TYPE`. The HTML is imported with `?raw` from `widgets/dist/`. Everything is inlined, so the CSP stays at its default (no external domains).
- `src/tools/open-order-form.ts`: the new tool, through `registerTenantTool` with a `z.strictObject({})` input and a small output (customers and products, capped).
- `src/server.ts`: register the resources and the new tool. Rewrite the three tool descriptions so the model picks the table, the chart or the form from what the user asks.
- Tenancy: the resources are static HTML with no company data, so every company gets the same file. Data reaches a widget only through tool results and `callServerTool`, both of which go through `/mcp`, the guard and RLS.

## Build setup (bundling)
```
widgets/
  tsconfig.json            # DOM lib, jsx: react-jsx, strict
  vite.config.ts           # @vitejs/plugin-react + vite-plugin-singlefile, root widgets/
  shared/useStockroomApp.ts  # useApp + useHostStyles from @modelcontextprotocol/ext-apps/react (theme, host CSS vars, autoResize)
  shared/types.ts          # import type of the tools' output shapes (no Zod in the bundle)
  orders-table/index.html + main.tsx
  sales-chart/index.html  + main.tsx
  order-form/index.html   + main.tsx
  dist/*.html              # build output, git-ignored
scripts/build-widgets.ts   # runs vite build() once per widget (singlefile needs one entry per build)
```
- Each widget builds to one self-contained HTML file, with JS and CSS inlined and no CDN imports, because the iframe's CSP blocks them.
- Scripts: `build:widgets` runs `node scripts/build-widgets.ts`. `dev`, `test` and `deploy` run `build:widgets` first, because the Worker imports `widgets/dist/*.html`. `typecheck` adds `tsc -p widgets`.
- The Worker's Vite build (the Cloudflare plugin) never bundles React; it only imports the finished HTML as a string. The widgets config doesn't load the Cloudflare plugin.
- `src/widgets/html.d.ts` declares `*.html?raw` as `string` for the main tsconfig.
- New pinned deps: `@modelcontextprotocol/ext-apps` 2.0.4, `react` and `react-dom` 19, plus dev deps `@vitejs/plugin-react`, `vite-plugin-singlefile`, `@types/react` and `@types/react-dom`. Exact versions are pinned at install.

## Widget rules
- Handlers are set before `connect()`. Widgets read `structuredContent` and fall back to the text.
- Theme comes from `hostContext.theme` and the host CSS variables, with a `:root.dark` override and `color-scheme`. Safe-area insets are honoured.
- Payloads stay small: the existing limits stay (orders paginated, summary at most 25 rows). The form lists at most 50 customers and 50 products.
- Links use `app.openLink`, never `window.open`. There are no remote images.
- Errors: if `isError` comes back from `callServerTool`, the widget shows the tool's message inline and keeps what the user entered.

## Tests (Vitest, Workers runtime)
- `test/widgets.test.ts`:
  - `tools/list` shows `_meta.ui.resourceUri` on the three tools.
  - `resources/read` returns `text/html;profile=mcp-app` with no `<script src=` pointing outside the file.
  - `open_order_form` returns only the caller's company's customers and products (cross-tenant).
- The existing isolation suite must still pass.

## Verification
1. Run `npm run build:widgets`, then check that `widgets/dist/` has three HTML files.
2. Run `npm run typecheck` and `npm test`; both must pass.
3. Run `npm run dev`, then use MCP Inspector on `/mcp`: list the resources, call each tool and confirm the text fallback.
4. Deploy (only when you ask). Test in claude.ai, Claude Desktop and ChatGPT (Plugins): rendering, light and dark themes, paging and regrouping callbacks, form submit, and the error state.
