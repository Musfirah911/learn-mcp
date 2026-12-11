Live /mcp URL: <paste your deployed https://learn-mcp-step-09.<your-subdomain>.workers.dev/mcp here>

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

(Fill in after testing: which widget each prompt showed, and anything that surprised you.)
