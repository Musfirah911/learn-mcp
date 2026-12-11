import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (React, CSS and JS inlined into one file each).
import ordersTableHtml from "../../widgets/dist/orders-table.html?raw";

// The widget files are static: they hold no company data, so every company gets the
// same HTML. Data reaches a widget only through tool results and callServerTool,
// which both go through /mcp, the guard and row-level security.
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";

const widgets = [{ name: "Orders table", uri: ORDERS_TABLE_URI, html: ordersTableHtml }];

export function registerWidgetResources(server: McpServer): void {
  for (const { name, uri, html } of widgets) {
    // Everything is inlined, so no _meta.ui.csp: the default blocks all outside domains.
    registerAppResource(server, name, uri, { description: `${name} widget` }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html }],
    }));
  }
}
