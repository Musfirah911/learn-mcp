Live /mcp URL: https://learn-mcp-step-09.mirealliora.workers.dev/mcp

## Widget test prompts

Each prompt should make Claude (and ChatGPT) pick a different widget. Run them in a new chat with the step 9 connector on. If a prompt picks the wrong tool, note which one and why, then change the tool description and try again.

| # | Prompt | Expected tool | Expected widget |
|---|---|---|---|
| 1 | Show me our most recent orders. | `list_orders` | Orders table (try Next and Previous) |
| 2 | Which orders did Al-Noor place since January? | `list_orders` | Orders table, filtered |
| 3 | Chart our sales by month for this year. | `get_sales_summary` | Sales chart (try the Group by menu) |
| 4 | Which products bring in the most revenue? | `get_sales_summary` | Sales chart, grouped by product |
| 5 | I need to enter a new order. | `open_order_form` | Order form (submit one, then check it in prompt 1) |
| 6 | Add an order for Al-Noor: 5 Cordless Drill 18V. | `create_order` | None. Claude has every detail, so it confirms and saves without a widget |

Also check, in light and dark themes: the text-only reply in MCP Inspector, an error shown inline (for example, submit the form with no customer), and that a second company never sees the first company's customers or orders.

## What I saw

- **Claude (claude.ai), company 1 (shared tier):** prompt 1 showed the orders table widget with the company's seeded orders. Prompt 5 opened the order form with the company's 12 customers and 16 products, and submitting it created a new order through `create_order`, called from inside the widget through the host.
- **Sales chart:** (fill in: did the bars and the table appear, and did Group by redraw them?)
- **ChatGPT, company 2 (a second user, shared tier):** prompt 1 showed the orders table widget with only company 2's orders. The order created in Claude for company 1 did not appear, so tenant isolation holds in the widgets too.
- **Setup notes:** each new company needed a `tenants:set` row and `neon:seed` on the `step-09` branch before it could see data. Until then the server refused it, or returned 0 orders.

## Screenshots

- `claude.png`: orders table widget in Claude
- `chatgpt.png`: orders table widget in ChatGPT

## Practice

Practice: 1A, 2A, 3C, 4D, 5A, 6D, 7D, 8C, 9B, 10C, 11D, 12A, 13D, 14C, 15A

## Reflection

What I learned: How a tool gets a screen with MCP Apps. The server registers a React widget, bundled into one self-contained HTML file, as a ui:// resource, and the tool's metadata points to it. The widget calls tools back through the host, so every click still runs as the signed-in user with the same tenant checks. Every tool still returns a text summary for clients that show no widgets.

What was hard and how I got past it: The setup, not the widgets. Creating the Hyperdrive configs failed because Windows PowerShell strips the quotes from JSON passed to a command, so I switched to a small Node script. The first deploy needed the auth secret before the Worker existed, so I deployed with a temporary secrets file. I also hit Neon's branch limit and freed space by deleting old dev branches. I kept passwords out of the screen and the chat by loading them from the clipboard.

What I will learn next on my own: How A2UI and AG-UI compare with MCP Apps, by watching the Google Cloud Next session on generative UI, so I know when a hosted chat front end would be the better choice.