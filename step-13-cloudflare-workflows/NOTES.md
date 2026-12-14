https://learn-mcp-step-13.mirealliora.workers.dev/mcp

# Step 13 notes: durable jobs with Cloudflare Workflows

## What I built

- `generate_sales_report`: a Workflow (`SalesReportWorkflow`, bound as `SALES_REPORT`, named `learn-mcp-step-13-generate_sales_report`) that builds a year-end sales report and publishes it only after an admin approves. Its steps, in order:
  1. `check-imports-1` to `check-imports-5`, each followed by a one-minute `step.sleep` (`wait-for-imports-N`) while step 12 imports are still running, so their orders reach the report. After the fifth check it goes on anyway and the report carries a note saying some imports were still running.
  2. `load-<year>-01` to `load-<year>-12`: one step per month, written to the `sales_report_lines` ledger.
  3. `compute-report`: adds the months up into the finished summary (totals, by month, top products, top customers).
  4. `wait-for-approval`: `step.waitForEvent`, up to 3 days. If nobody approves, `record-expired` marks the report expired.
  5. `publish-report`: re-checks both people's rights and publishes. A run that cannot continue ends in `record-refusal` or `record-failure`.
- `start_sales_report`: checks the company has orders in that year (default: the last full year, chosen by the tool and passed in as a plain number so step names never change on replay), records the run in Neon and starts the Workflow. It returns the report ID at once, which is also the Workflow instance ID.
- `get_report_status`: which step the report is at, or its figures, or why it was refused, failed or expired. Any member of the company can read its reports.
- `approve_report`: admins only. It looks the report up in Neon before the ID reaches the Workflow binding, then sends the approval event. The approver comes from the verified token, never from tool input.
- Every step passes the next one only small totals; the data goes in Neon, because a saved step result is capped at 1 MiB. Ledger rows are upserted by key, so a retried step writes the same rows. Steps that talk to the database retry 4 times, 10 seconds apart with exponential backoff.
- Tenant isolation: the Workflow's params carry the tenant envelope (`orgId`, `userId`, `requestId`). Another company's report ID gets the same answer as a made-up one.
- Tested: the full suite passes, 577 tests, including `test/reports.test.ts` (retry of a failing month, a month added twice, expiry, a failing step, imports still running, and another company's calls).

## Setup notes

- Step 13 reuses step 11's Hyperdrives (`learn-mcp-step-11` and `learn-mcp-step-10-enterprise-1`), because the Free plan allows only 10. So the live step 13 reads the `step-11` Neon branch and there is no `step-13` branch. `step-13-dev` is only for local work and the tests.
- Migration 0014 (`sales_reports` and `sales_report_lines`, both with forced row-level security; nothing existing changed) is applied to the `step-11` branch and to step 10's enterprise database. It had to be additive, because the live step 11 and step 12 Workers read the same branch.
- I created the two queues by hand before the first deploy: `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq`. The step 12 import code is still part of this Worker, and a deploy with a queue consumer needs its queues to exist.
- I deployed with a secrets file, using `cf deploy`'s `--secrets-file` option on `.env.secrets`. The file is git-ignored (`.env.*`) and declares only `BETTER_AUTH_SECRET`, so no secret value went into a chat or a commit.

## Authority at run time

`test/reports.test.ts`, "doesn't publish when the approver was demoted after approving": the report is built and approved, the approver is then demoted in D1, and `publish-report` marks the report `refused` with the reason and publishes nothing. The next test does the same when the user who started the report was removed from the company, and a third stops a run whose starter was removed before it began, so it builds nothing. The check is inside the same step as the write, because a step's result is saved and a separate "is the approver still an admin?" step would replay an old yes.

## Practice Question

Practice: 1C, 2B, 3A, 4D, 5B, 6B, 7A, 8C, 9D, 10C, 11C, 12A, 13D, 14B, 15D  

## Reflection

What I learned: My generate_sales_report Workflow runs the report as saved steps with fixed names, so a crash skips finished steps, and it waits for an admin's approval with step.waitForEvent, re-checking that admin right before publishing.

What was hard and how I got past it: My first deploy failed twice, so I created the copied queues by hand and deployed with a separate secrets file holding only `BETTER_AUTH_SECRET`, because `.dev.vars` also had the localhost URL that would break live sign-in. My internet also kept dropping during tests: one full run took about 5 hours and failed 127 tests. I learned to read the errors before trusting the count, delete the leftover Neon test branches, and rerun only the failed files, which then all passed (265 of 265).

What I will learn next on my own: How Workflows handle retries and limits on the free plan, and how the MCP Tasks extension in step 14 puts a standard shape on what I built by hand here.