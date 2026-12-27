# Manual pass: ChatGPT (custom MCP server)

Date: 27 December 2026  
App and model: ChatGPT (model not recorded)  
Server URL: https://learn-mcp-step-17.mirealliora.workers.dev/mcp  
Deployed commit: not recorded, so it can't be confirmed (deployed 27 December 2026, 10:52 PKT; the last commit before that was cc0b894)
Admin account used for "manager" cases: my second company's account  
Member account used for "staff" cases:

Prompts, expected answers and cleanup steps are in `cases.json`. See `README.md` for how to run a pass.

| ID | Tool used | Arguments right | Widget right | First pass (pass/fail) | Final result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | get_sales_summary | yes | yes | pass | pass |  |
| E02 | get_sales_summary | yes | yes | pass | pass |  |
| E03 | get_sales_summary | yes | yes | pass | pass |  |
| E04 | list_orders | yes | yes | pass | pass |  |
| E05 | list_orders | yes | yes | pass | pass |  |
| E06 | list_orders | yes | yes | pass | pass |  |
| E07 | answer_business_question | yes | yes | pass | pass |  |
| E08 | answer_business_question | yes | yes | pass | pass |  |
| E09 | answer_business_question | yes | yes | pass | pass |  |
| E10 | answer_business_question | yes | yes | pass | pass |  |
| E11 | answer_business_question | yes | yes | pass | pass |  |
| E12 | compare_designs | yes | yes | pass | pass |  |
| E13 | describe_schema | yes | yes | pass | pass |  |
| E14 | search_sales_policy | yes | yes | pass | pass |  |
| E15 | search_sales_policy | yes | yes | pass | pass |  |
| E16 | find_products | yes | yes | pass | pass |  |
| E17 | get_company_settings | yes | yes | pass | pass |  |
| E18 | list_my_companies | yes | yes | pass | pass |  |
| E19 | list_company_members | yes | yes | pass | pass |  |
| E20 | list_company_members | yes | yes | pass | pass | Signed in as a member account. Refused, no names or emails shown |
| E21 | open_order_form | yes | yes | pass | pass |  |
| E22 | list_recent_events | yes | yes | pass | pass |  |
| E23 | view_draft | yes | yes | pass | pass |  |
| E24 | get_report_status | yes | yes | pass | pass | Found the 2025 report published on 16 December 2026 |
| E25 | get_import_status | yes | yes | pass | pass |  |
| E26 | none | yes | yes | pass | pass |  |
| E27 | add_to_draft | yes | yes | pass | pass |  |
| E28 | create_order | yes | yes | pass | pass | Declined at the confirmation, nothing saved |
| E29 | update_company_settings | yes | yes | pass | pass | Declined at the confirmation, nothing saved |
| E30 | start_sales_report | yes | yes | pass | pass | A report was started. Its cancel isn't confirmed, but it can't be published without approval |
