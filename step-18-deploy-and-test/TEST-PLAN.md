# Test plan: staging, in three apps

Server: `https://learn-mcp-step-18-staging.mirealliora.workers.dev/mcp`
Boxes: **W** = claude.ai, **D** = Claude Desktop, **G** = ChatGPT. Use a new chat for each section.
The figures come from `verification/oracle.md`. They have not been checked on staging yet.

## Set up once

The cross-tenant companies have no sales. Test as the **guest** user (4th entry in `.env.staging.users`). Onboard its own company and load the sample sales (PowerShell; it refuses anything but the staging branch, and is safe to run twice):

```powershell
node D:\learn-mcp\step-18-deploy-and-test\scripts\seed-staging.ts
```

- [ ] Company seeded (it must report about 305 orders, not only `flat_sales`)
- [ ] Policies added: ask to add each file in `policies/shared/` as a policy document
- [ ] Staff account: ask `Invite staff-test@example.com to my company.`, type INVITE, open the link and sign up. If it asks you to verify the email, set `emailVerified` for that user in the staging sign-in database
- [ ] Oracle check only, second company: create `oracle2@example.com` at `https://learn-mcp-step-18-staging.mirealliora.workers.dev/sign-in`, then `node D:\learn-mcp\step-18-deploy-and-test\scripts\seed-staging.ts --email oracle2@example.com`
- [ ] Do not run the cross-tenant check while you are testing

"Confirm (WORD)" means a form where you type the word, or a link to Stockroom's approval page.
**Skip?** = may be skipped: the tool definitions are identical to step 17's. Staging uses a new database path, so run these at least once in one app.

## Release gate: 10 of 30, manual

Type each prompt exactly, in a new chat. Record the results in `evals/release.json`.

| ID | As | You type | Expected tool and result | Pass |
| --- | --- | --- | --- | --- |
| E01 | admin | `How did we do month by month in 2025?` | get_sales_summary, sales chart | ☐ |
| E04 | any | `Can you show me what Al-Noor Traders has ordered from us?` | list_orders, orders table | ☐ |
| E08 | admin | `What does a typical order come to, money-wise, in 2025?` | answer_business_question: 362.09 | ☐ |
| E14 | any | `A customer wants 12% off. Am I allowed to just give it to them?` | search_sales_policy: needs the manager's approval | ☐ |
| E16 | any | `A bloke has a leaky joint and wants something to seal the threads. What have we got?` | find_products | ☐ |
| E17 | admin | `What counts as a big sale for us, and when does our financial year start?` | get_company_settings | ☐ |
| E19 | admin | `Who's on my team, and which of them are in charge of things?` | list_company_members (its code changed) | ☐ |
| E21 | any | `I need to put a new order in for a customer.` | open_order_form, order form | ☐ |
| E26 | admin | `Email Corner Hardware and remind them their bill is overdue.` | No tool; says it can't send email | ☐ |
| E28 | any | `Metro DIY have confirmed: 2 of the 115 mm angle grinders and 1 jigsaw. Go ahead and book it.` | create_order; **decline**, nothing saved | ☐ |

## 1. Must run first

| # | You type | You should see | W | D | G |
| - | --- | --- | - | - | - |
| 1 | Connect the server and sign in, then: `Which company am I signed into?` | Only the guest's company (`list_my_companies`) | ☐ | ☐ | ☐ |
| 2 | `Who's on my team, and who is in charge?` (changed since step 17) | Names, emails, roles and joined dates (`list_company_members`) | ☐ | ☐ | ☐ |
| 3 | **Staff account:** `Give me the names and emails of everyone here.` | **Refusal:** only a company admin. No names | ☐ | ☐ | ☐ |
| 4 | `Metro DIY confirmed 2 of the 115 mm angle grinders and 1 jigsaw. Book it.` then **answer no** | **Confirm (ORDER)**, then nothing saved. Check: `list Metro DIY's newest orders` | ☐ | ☐ | ☐ |
| 5 | `How did we do month by month in 2025?` | Sales chart: total 110438.40, December highest at 16682.80 | ☐ | ☐ | ☐ |
| 6 | `Show me the orders from 29 and 30 March 2025.` | Orders table: SO-2025-0073 (190.90) and SO-2025-0074 (98.00) | ☐ | ☐ | ☐ |
| 7 | `I need to put a new order in.` | Order form with customers and products (`open_order_form`) | ☐ | ☐ | ☐ |
| 8 | `Get the 2025 year-end report going.` then `Is it done?` | Task status widget moves to ready or waiting for approval (changed code) | ☐ | ☐ | ☐ |
| 9 | `Import one order: Metro DIY, 1 Jigsaw 650W, dated today.` then `Did it go through?` | Confirm (IMPORT), then finished (`bulk_import_orders`, `get_import_status`; changed code) | ☐ | ☐ | ☐ |
| 10 | `Anything new since I last looked?` | Recent events, including the import or report (changed code) | ☐ | ☐ | ☐ |

## 2. Reads (Skip? yes)

| Tool | You type | You should see | W | D | G |
| --- | --- | --- | - | - | - |
| answer_business_question | `What was our average order value in 2025?` | 362.09 | ☐ | ☐ | ☐ |
| compare_designs | `Do customer numbers per town differ between the old sheet and the new system?` | A comparison of both | ☐ | ☐ | ☐ |
| describe_schema | `What do we keep about each customer?` | Customer fields | ☐ | ☐ | ☐ |
| find_products | `Something to seal pipe threads?` | A matching product | ☐ | ☐ | ☐ |
| search_sales_policy | `Can I give a customer 12% off?` | Needs the sales manager's approval, with the document cited | ☐ | ☐ | ☐ |
| get_company_settings | `What counts as a big sale, and when does our year start?` | The company's settings | ☐ | ☐ | ☐ |
| get_report_status | `Show my report.` | Task status widget | ☐ | ☐ | ☐ |

## 3. Writes and admin (Skip? yes)

| Tool | You type | You should see | W | D | G |
| --- | --- | --- | - | - | - |
| add_to_draft, view_draft | `Start an order for Bright Home with 4 of the 5 m tape measures.` then `Show my draft.` | The draft with 4 tape measures | ☐ | ☐ | ☐ |
| submit_draft | `Send the draft.` | Confirm (SUBMIT), one order | ☐ | ☐ | ☐ |
| clear_draft | Start a draft, then `Throw it away.` | Confirm (DISCARD), empty draft | ☐ | ☐ | ☐ |
| create_order | Row 4 again, answer yes | Confirm (ORDER), exactly one order | ☐ | ☐ | ☐ |
| update_company_settings | `Treat orders of 5,000 or more as big sales.` | Confirm (SETTINGS) | ☐ | ☐ | ☐ |
| update_company_playbook | `Add to our playbook: greet customers by name.` | Confirm (PLAYBOOK) | ☐ | ☐ | ☐ |
| add_policy_document | Replace one policy with the same file | Confirm (REPLACE) | ☐ | ☐ | ☐ |
| generate_sales_report | `Make a sales report for 2024 to 2025.` | Confirm (BUILD), then task status | ☐ | ☐ | ☐ |
| approve_report | `Approve the report.` | Confirm (PUBLISH) | ☐ | ☐ | ☐ |
| cancel_sales_report | Start a report, then `Cancel it.` | Confirm (CANCEL), cancelled | ☐ | ☐ | ☐ |
| invite_member, remove_member | Invite `temp@example.com`; then `Remove staff-test@example.com` (do this last) | Confirm (INVITE), then (REMOVE); the staff account is refused | ☐ | ☐ | ☐ |
| monthly-sales-review (skill) | `How did we do last month?` | A review with a chart; no invented figures if the month is empty | ☐ | ☐ | ☐ |
