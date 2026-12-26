# Observability: finding out what happened

Worker: `learn-mcp-step-17`. Nothing here has been checked against a deployed Worker yet.

## Where to look first

1. Find the `tool_call` line for the call. Every tool call writes one.
2. Copy its `requestId`.
3. Search for that `requestId`: it finds the other lines and the traces for the same request.

```json
{"event":"tool_call","at":"2026-12-26T10:15:02.114Z","actor":"user:u_8f2","tool":"create_order","orgId":"org_31c","userId":"u_8f2","requestId":"6b1f0c2e-9a47-4a8e-b0d1-5f3f2a1c7e90","outcome":"ok","result":"ok","errorType":null,"durationMs":412}
```

`orgId` is the company. This line is also the audit line from step 16, with `result` and `errorType` added.

| Field | Meaning |
| --- | --- |
| `result` | `ok`, `refused` (we said no on purpose) or `error` (something broke) |
| `errorType` | `rejected`, `invalid_input`, `not_admin`, `rate_limit`, `confirmation`, `protocol`, `storage`, `queue`, `workflow`, `ai`, `config`, `exception` |
| `outcome` | the older, finer field. `asked` means we asked the user to confirm and **nothing was done yet** |
| `durationMs` | time spent waiting on databases and services |

A request turned away before any tool ran (no token, removed member, missing permission, too large, sign-up cap) has an `auth_refused` line instead, with a `reason`. It has no `requestId`.

Other lines: `import_message` (imports), `event_message` (updates), `report_step` (reports), `task_request` and `event_request` (protocol methods), and `..._error` or `..._failed` lines with a short code.

## The commands

Run these from this folder. `tail` shows only what happens while it is running.

```bash
npx cf observability tail --worker learn-mcp-step-17
```

For older lines (7 days), use the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-17 → Observability**. Filter on `requestId`, `event`, `tool` or `orgId`. Traces are in the same place.

## "It said done, but nothing was saved"

1. Find the `tool_call` line. No line at all: the app never called the tool.
2. `outcome: "asked"`: we only asked for confirmation. The user has to say yes.
3. `result: "refused"` or `"error"`: nothing was saved, or for `exception` we can't be sure. Check the data.
4. `tool` is `bulk_import_orders`: `ok` only means the rows were queued. See "My import is stuck".
5. `tool` is `add_to_draft`: a draft is not an order until `submit_draft`.
6. `tool` is `start_sales_report` or `generate_sales_report`: the report is built later. See the report commands below.

## "It's slow"

1. Look at `durationMs` on the `tool_call` line.
2. Open the trace for that request. The span `tool_call` has `request.id`; inside it, find the longest of `db.transaction`, `queue.send`, `workflow.create` and the automatic D1, KV and fetch spans.
3. A slow first call after a quiet time is usually Neon waking up.

## "I was refused"

1. Look for `auth_refused` near that time and read `reason`.
2. Otherwise read `errorType` on the `tool_call` line: `not_admin` (needs an admin), `rate_limit` (wait a minute), `confirmation` (expired, declined or changed: ask again), `invalid_input` (the app sent wrong arguments), `rejected` (the tool's own message told the user why).

## "My import is stuck"

1. Ask for the status with the `get_import_status` tool.
2. Search the logs for `import_message` with the `importId`. `outcome: "retry"` means it will be tried again. `refused` means the starter lost the right to import. `marked_failed` means it ran out of retries.
3. Check the queues:

```bash
npx cf queues list
npx cf queues metrics get <queue-id>
npx cf queues consumers list --queue-id <queue-id>
```

Do this for `learn-mcp-step-17-order-imports` and `learn-mcp-step-17-order-imports-dlq`.

## Reports

```bash
npx cf workflows instances list --workflow-name learn-mcp-step-17-generate_sales_report
npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-17-generate_sales_report
```

Then search the logs for `report_step` with the `reportId`.

## Linking a tool call to its background work

Cloudflare does not join a queue consumer's or a Workflow's trace to the tool call's trace. Its docs say trace context is not passed on automatically. So:

- Search for the `requestId`. The queue message and the Workflow input carry it.
- Consumer spans (`queue.import`, `queue.event`, `queue.delivery`, `workflow.run`) also have `request.id`, and `origin.trace_id` when the call was traced. Open that trace ID to see the call.

## What is never logged, and where the platform may still record it

Our lines hold IDs, codes and counts only. No arguments, results, names, emails, tokens, confirmation codes, CSV, policy text or error messages. Cloudflare records some things by itself, so know these:

- **Traces record the address of every outgoing request.** The part after `?` is cut (`redactQueryString`), but a webhook address with a key in its **path** would show up. To prevent that, set `traces.enabled` to `false` in `cloudflare.config.ts`.
- Traces record D1 SQL text and KV key names (our keys start with the company ID).
- A Workflow step that fails keeps its error message in the instance details (`cf workflows instances get`), and a database message can quote a value.
- Automatic per-request logs are off (`invocationLogs: false`).

## Free plan limits

From Cloudflare's docs on 2026-12-26: logs and traces share 0.5 GB a day, kept 7 days. Over the limit, new data is dropped until 00:00 UTC; nothing is billed. One log line can be 256 KB. Tracing is in beta. To save space, lower `headSamplingRate` (1 keeps everything).

## Known gaps

- If the SDK refuses a finished result (it doesn't match the output schema), the line still says `ok`.
- A call for a tool that doesn't exist, or with more than 200 argument items, writes no line.

## Commands not run yet

**None of the commands above have been run against this Worker**, because it isn't deployed. I checked their names and options with `--help` only.
