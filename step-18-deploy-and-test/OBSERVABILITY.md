# Observability: finding out what happened

Worker: `learn-mcp-step-18`. Checked against the deployed Worker on 27 December 2026. What is still unchecked is listed at the end.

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
| `outcome` | the older, finer field. `asked` means we asked the user to confirm and **nothing was done yet**. `answered` means no tool ran: the person answered on the approval page |
| `confirmation` | only on the one line where a person's answer became known: `approved`, `declined` or `expired` |
| `durationMs` | time spent waiting on databases and services |

A request turned away before any tool ran (no token, removed member, missing permission, too large, sign-up cap) has an `auth_refused` line instead, with a `reason`. It has no `requestId`.

Other lines: `import_message` (imports), `event_message` (updates), `report_step` (reports), `task_request` and `event_request` (protocol methods), and `..._error` or `..._failed` lines with a short code.

## The commands

Run these from this folder. `tail` shows only what happens while it is running.

```bash
npx cf observability tail --worker learn-mcp-step-18
```

For older lines (7 days), query them. Run this in Git Bash. Times are Unix milliseconds. If your network times out, run `export NODE_OPTIONS=--dns-result-order=ipv4first` first.

```bash
FROM=$(node -e 'console.log(Date.now()-7*864e5)'); TO=$(node -e 'console.log(Date.now())')
npx cf o11y telemetry query --query-id adhoc --view events --limit 100 \
  --timeframe-from $FROM --timeframe-to $TO \
  --parameters-filters '[{"key":"$metadata.service","operation":"eq","type":"string","value":"learn-mcp-step-18"},{"key":"event","operation":"eq","type":"string","value":"tool_call"}]'
```

- Filter keys have no `source.` prefix, although the JSON that comes back nests the fields under `source`: `event`, `tool`, `requestId`, `request.id` (spans).
- `requestId` finds the log lines. `request.id` finds the custom spans. For a whole trace, take `$metadata.traceId` from one of those and filter on it.
- One call returns at most 2,000 events. For the next page add `--offset <last $metadata.id> --offset-direction next`.
- `--view calculations` with `--parameters-calculations` gives counts and `cpu_time_ms` for invocations (filter on `cloudflare.outcome` exists).

Or use the Cloudflare dashboard: **Workers & Pages → learn-mcp-step-18 → Observability**. Filter on `requestId`, `event`, `tool` or `orgId`. Traces are in the same place.

## "It said done, but nothing was saved"

1. Find the `tool_call` line. No line at all: the app never called the tool.
2. `outcome: "asked"`: we only asked for confirmation. The user has to say yes. An answer on the approval page is an `answered` line with the same `requestId` as the `asked` line; the call that then saves has its own `requestId` and `outcome: "ok"`.
3. `result: "refused"` or `"error"`: nothing was saved, or for `exception` we can't be sure. Check the data.
4. `tool` is `bulk_import_orders`: `ok` only means the rows were queued. See "My import is stuck".
5. `tool` is `add_to_draft`: a draft is not an order until `submit_draft`.
6. `tool` is `start_sales_report` or `generate_sales_report`: the report is built later. See the report commands below.

## "It's slow"

1. Look at `durationMs` on the `tool_call` line.
2. Open the trace for that request. The span `tool_call` has `request.id`; inside it, find the longest of `db.transaction`, `queue.send`, `workflow.create` and the automatic D1, KV and fetch spans.
   - Look outside `tool_call` too. Sign-in, membership and rate-limit work runs before it and is not in `durationMs` (about 1.1 s of one 3.65 s `create_order` request).
   - There are no spans for single Postgres queries. The `connect` span inside `db.transaction` starts and ends with it, so don't read it as the time taken to connect.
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

Do this for `learn-mcp-step-18-order-imports` and `learn-mcp-step-18-order-imports-dlq`. `queues list` gives the IDs. It also prints a `result_info:` line on stderr, so don't pipe `2>&1` into a JSON reader.

## Reports

```bash
npx cf workflows instances list --workflow-name learn-mcp-step-18-generate_sales_report
npx cf workflows instances get <report_id> --workflow-name learn-mcp-step-18-generate_sales_report
```

Then search the logs for `report_step` with the `reportId`.

## Linking a tool call to its background work

Cloudflare does not join a queue consumer's or a Workflow's trace to the tool call's trace: they have different trace IDs. Seen for the event queue and the report Workflow. So:

- Search for the `requestId`. The queue message and the Workflow input carry it.
- Consumer spans (`queue.import`, `queue.event`, `queue.delivery`, `workflow.run`) also have `request.id`, and `origin.trace_id` when the call was traced. Open that trace ID to see the call.

## What is never logged, and where the platform may still record it

Our lines hold IDs, codes and counts only. No arguments, results, names, emails, tokens, confirmation codes, CSV, policy text or error messages. Cloudflare records some things by itself, so know these:

- **Traces record the address of every request, in and out.** The part after `?` is cut (`redactQueryString`), but a webhook address with a key in its **path** would show up. To prevent that, set `traces.enabled` to `false` in `cloudflare.config.ts`.
- Traces record D1 SQL text and KV key names (our keys start with the company ID). Bound values were not in the spans.
- **Request spans record the caller's country, region, city, timezone and user agent.** For the sign-in and invitation pages that is a real person's browser. Don't share raw exports or screenshots of those spans.
- A Workflow step that fails keeps its error message in the instance details (`cf workflows instances get`), and a database message can quote a value.
- Automatic per-request logs are off (`invocationLogs: false`).

## Free plan limits

From Cloudflare's [Observability pricing](https://developers.cloudflare.com/observability/pricing/) on 2026-12-27: 0.5 GB of ingestion a day, kept 7 days. The allowance is **per account**, shared by every Worker's logs and traces and some other products, so earlier steps use it too. Over the limit, Cloudflare stops taking new data until 00:00 UTC; data already stored stays, and nothing is billed. One log line can be 256 KB. To save space, lower `headSamplingRate` (1 keeps everything).

## Known gaps

- `expired` is written when someone comes back to an expired request. If nobody does, there is only the `asked` line.
- If the SDK refuses a finished result (it doesn't match the output schema), the line still says `ok`.
- A call for a tool that doesn't exist, or with more than 200 argument items, writes no line.

## What has been checked

Run for real on 26 and 27 December 2026:

- `tool_call`, `auth_refused`, `report_step` and `event_message` lines; `result` `ok` and `refused` (`confirmation`, `rejected`, `not_admin`).
- `cf o11y telemetry query` (events and calculations), `cf queues list`, `metrics get`, `consumers list`, `cf workflows instances list` and `get`.
- Traces with `tool_call`, `db.transaction` and `queue.send` spans, and `origin.trace_id` leading back to the call.
- A scan of the logs and traces up to 07:30 UTC on 27 December found no emails, personal names, tokens or connection strings. The account's `workers.dev` subdomain is in every URL.

Not checked:

- `import_message` lines and `queue.import` spans: no bulk import was run on this Worker.
- A `result: "error"` line, and a failed Workflow step: none happened.
- `cf observability tail` connected, but no call was made while it ran.
- The dashboard views.
