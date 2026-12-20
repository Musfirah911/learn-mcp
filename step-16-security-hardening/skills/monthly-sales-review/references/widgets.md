# Which result shows what

Hosts that support MCP Apps draw a widget for these tools. Hosts that do not still get the text and structured result, so write your summary from the numbers either way.

| Question | Tool | What the user sees |
| --- | --- | --- |
| How did sales trend by month? | `get_sales_summary` with `group_by: "month"` | SalesChart: a bar chart with the same numbers in a table |
| Which products or customers led? | `get_sales_summary` with `group_by: "product"` or `"customer"` | SalesChart, highest revenue first |
| Which individual orders were large? | `list_orders` | OrdersTable: orders newest first, with Previous and Next paging |

Notes:

- Do not call a tool again just to show a widget a second time. The result is already on screen.
- `get_sales_summary` totals cover the whole period whatever the `limit`. Use `totals`, not the sum of the rows.
- `list_orders` reports how many orders match and their total value in every reply, so do not page through everything to count.
