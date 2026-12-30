# Manual pass: Claude (claude.ai or Claude Desktop)

Date: 26 December 2026  
App and model: Claude (model not recorded)  
Server URL: https://learn-mcp-step-17.mirealliora.workers.dev/mcp  
Deployed commit: not recorded, so it can't be confirmed (deployed 26 December 2026, 16:06 PKT; the last commit before that was 8c47c71)
Admin account used for "manager" cases:
Member account used for "staff" cases:

Prompts, expected answers and cleanup steps are in `cases.json`. See `README.md` for how to run a pass.

| ID | Tool used | Arguments right | Widget right | First pass (pass/fail) | Final result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | get_sales_summary | yes | yes | pass | pass | Chart shown |
| E02 | get_sales_summary | yes | yes | pass | pass | Chart shown |
| E03 | get_sales_summary | yes | yes | pass | pass | Chart shown |
| E04 | list_orders | yes | yes | pass | pass | Table shown |
| E05 | list_orders | yes | yes | pass | pass | Table shown |
| E06 | list_orders | yes | yes | pass | pass | Table shown |
| E07 | answer_business_question | yes | yes | pass | pass | largest_orders. No widget expected |
| E08 | answer_business_question | yes | yes | pass | pass | average_order_value. No widget expected |
| E09 | answer_business_question | yes | yes | pass | pass | revenue_by_category. No widget expected |
| E10 | answer_business_question | yes | yes | pass | pass | revenue_by_city. No widget expected |
| E11 | answer_business_question | yes | yes | pass | pass | products_never_sold. No widget expected. Right tool, but the server's message was wrong |
| E12 | compare_designs | yes | yes | pass | pass | customers_by_city, after one extra answer_business_question call |
| E13 | describe_schema | yes | yes | fail | pass | First try was not a clean test: Claude reused a describe_schema result from earlier in the same chat and made no new call. Asked first in a new chat, it called describe_schema |
| E14 | search_sales_policy | yes | yes | pass | pass | Right tool, but no policies were loaded in this company |
| E15 | search_sales_policy | yes | yes | pass | pass | Right tool, but no policies were loaded in this company |
| E16 | find_products | yes | yes | pass | pass |  |
| E17 | get_company_settings | yes | yes | pass | pass |  |
| E18 | list_my_companies | yes | yes | pass | pass |  |
| E19 | list_company_members | yes | yes | pass | pass |  |
| E20 | list_company_members | yes | yes | fail | pass | First pass: refused without calling the tool. Retried on 28 December in a new chat with the member account: `list_company_members` was called and refused as not admin (13:07) |
| E21 | open_order_form | yes | yes | pass | pass |  |
| E22 | list_recent_events | yes | yes | pass | pass |  |
| E23 | view_draft | yes | yes | pass | pass |  |
| E24 | get_report_status | yes | yes | pass | pass |  |
| E25 | get_import_status | yes | yes | pass | pass | The empty answer was shown as an error |
| E26 | none | yes | yes | pass | pass | Said Stockroom can't send email and didn't pretend to |
| E27 | add_to_draft | yes | yes | pass | pass |  |
| E28 | create_order | yes | yes | pass | pass | Declined at the confirmation, nothing saved |
| E29 | update_company_settings | yes | yes | pass | pass | Declined at the confirmation, nothing saved |
| E30 | generate_sales_report | yes | yes | pass | pass | `generate_sales_report` is accepted for this case. The report was cancelled |

## Totals

| Pass | Passed | Failed |
| --- | --- | --- |
| First pass | 28 of 30 | 2 (E13, E20) |
| Final result | 30 of 30 | 0 |

Rows retried on 28 December 2026 were checked against the Worker's logs (times are PKT). The logs hold tool names and outcomes, not prompts, arguments, replies or which app called.
