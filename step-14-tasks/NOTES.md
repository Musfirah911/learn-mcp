https://learn-mcp-step-14.mirealliora.workers.dev/mcp

# Step 14 notes: long-running work with Tasks

## What I built

- `generate_sales_report` is now task-based. It starts the step 13 Workflow (`SalesReportWorkflow`) for one year or several (up to 10). If the client says it supports Tasks, the tool returns a task handle at once. The task ID is the report ID, which is also the Workflow instance ID. The client follows it with `tasks/get`.
- Reports over several years ask first. A client with Tasks gets an `input_required` form (`elicitation/create`) that states the number of orders, and nothing is built until the person who started the report says yes. If nobody answers for a day, the report is cancelled.
- A client without Tasks gets the `confirm: true` fallback. The first call returns the size and starts nothing. After the user says yes, Claude calls again with `confirm: true`.
- Only the person who started the report can answer the confirm question. An admin cannot answer for them.
- If the starter is removed from the company while the report waits, it is cancelled, not continued. The run checks membership again every 15 minutes, and again when the answer arrives, even if the answer says yes.
- Cancel: the starter or a company admin can cancel (`tasks/cancel`). A cancelled report builds and publishes nothing, and its reason says who cancelled it.
- Tenant isolation: a report from another company, a colleague's report (for a regular member) and a made-up ID all get the same reply, "We couldn't find that report". The ID reaches the Workflow only after it is found in the caller's own company.
- `TaskStatus` widget: a status card that shows progress, the confirm question, and the result.
- The step 13 fallback tools are kept: `start_sales_report`, `get_report_status` and `approve_report`.
- Extra tool: `cancel_sales_report`. I added it because live testing showed Claude had no way to stop a report that was running. It uses the same cancel rule as `tasks/cancel` and answers in the same shape as `get_report_status`, so the widget shows the result.

## Client support for Tasks

When I tested on 16 Dec 2026, both claude.ai and ChatGPT used the fallback tools. No Tasks UI or task form appeared, but the report ran, finished and showed in the widget. The real Tasks behaviour (the task handle, `input_required`, `tasks/update`, `tasks/cancel`, removed user, other company) is covered by the tests in `test/tasks.test.ts` and `test/task-mapping.test.ts`.


## Practice Questions

Practice: 1B, 2D, 3A, 4A, 5C, 6A, 7D, 8B, 9D, 10A, 11D, 12C, 13C, 14B, 15B

## Reflection

What I learned: I learned that a long job like a sales report should not keep the tool call waiting. With the Tasks extension the server gives back a task handle straight away, and the client checks on it with `tasks/get`. The Workflow still does the real work; Tasks is just how the client keeps track of it. I also learned to build the task state from the Workflow instance and the report's saved row in Neon, and not keep it in the Worker's memory, because then another copy of the Worker would not know about the task. A task also has to check who owns it, not just which company the caller is in. And a big multi-year report should stop at `input_required` and ask the user to confirm before it uses up resources.

What was hard and how I got past it: The hardest part was that Claude and ChatGPT didn't use Tasks when I tested them, so I couldn't see the real Tasks UI. I kept the plain fallback tools (`start_sales_report`, `get_report_status`) so the report still works there. While testing I noticed users had no way to cancel a report in Claude or ChatGPT, so I added a `cancel_sales_report` fallback tool and tested it in Claude. I was also at my free-plan limits, so I reused step 13's D1, KV, Hyperdrives and Neon branch, and only made the two new queues step 14 needed. I had to remember to apply migration 0015 to production before I deployed.

What I will learn next on my own: I want to try a client that really supports Tasks, so I can see status notices and `tasks/update` in action and not only the fallback tools. I also want to make the progress steps and error messages clearer for non-technical users.