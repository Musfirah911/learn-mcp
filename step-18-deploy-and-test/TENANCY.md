# TENANCY.md: how Stockroom keeps its customers' data apart

Stockroom's sales server serves many companies (tenants) from one Worker. This record compares the three ways to keep their data apart, records the decision, and lists every place the server touches company data with the plan for how each gets the tenant context.

Sources: [Neon: multitenancy](https://neon.com/docs/guides/multitenancy), book lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/), [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/), and field guides F7 and F9.

> **Step 11 resources (Hyperdrive limit).** The main database (`neondb`) is on the new Neon project (`step-11` branch, Hyperdrive `learn-mcp-step-11`). The free plan allows only 10 Hyperdrives, so `HYPERDRIVE_ENTERPRISE_1` stays bound to step 10's `learn-mcp-step-10-enterprise-1`: the enterprise tenant shares step 10's enterprise database. Step 11 never changes it. The empty `stockroom_enterprise_1` on the new project's branches is used only by `neon:migrate:all` and the tests.

> **Step 18.** Production reuses step 17's D1 database, KV namespace, Hyperdrives, Neon branches and `BETTER_AUTH_SECRET`. Its queues and Workflow are its own (`learn-mcp-step-18-…`). See `plan.md`. The note below is step 17's.
>
> **Step 17 resources (free-plan limits).** Step 17 reuses step 11's Hyperdrives, as steps 12 to 16 did, so the deployed Worker reads the `step-11` Neon branch and step 10's enterprise database, and migrations that the live Worker must see are applied there. There is no `step-17` branch. Keep step 17's migrations additive, because the live step 11 to 16 Workers read the same branch. D1 is at the free plan's limit of 10, so step 17 shares step 13's sign-in database (`learn-mcp-step-13-auth`, also used by steps 15 and 16) and must use step 13's `BETTER_AUTH_SECRET`; it runs no D1 migrations. `REQUEST_STATE_SECRET` is step 17's own. Its queues and its Workflow are its own (`learn-mcp-step-17-…`), because a queue has one consumer and a Workflow belongs to one Worker. **Tests run in a separate Neon project** (not the live one), whose default branch stays empty: each test run branches from it and migrates two new empty databases. `step-13-dev` in the live project is the dev branch.

## 1. The three models

| | **Shared schema + RLS** (pool) | **Schema per tenant** (bridge) | **Database or Neon project per tenant** (silo) |
| --- | --- | --- | --- |
| What a company gets | Some rows in shared tables, each carrying `org_id` | Its own set of tables in its own Postgres schema | Its own database; as a Neon project, its own compute, storage and region too |
| **Isolation** | Enforced by Postgres: `FORCE ROW LEVEL SECURITY` with a policy on `current_setting('app.tenant_id', true)`. A query that forgets its `WHERE org_id` still sees only the caller's rows, and a path that forgets to set the company sees nothing (fails closed). Weak points are outside RLS: a role with `BYPASSRLS`, `SECURITY DEFINER` functions, views without `security_invoker`, `TRUNCATE`, and anything that sets the company wrongly. | Decided by `search_path`. A forgotten filter reads whatever schema is set, and a wrong or stale `search_path` on a pooled connection reads another company's tables. No second guard. | Strongest: a connection to one database can't name another's tables. The risk moves to routing: picking the wrong database reads the wrong company in full. |
| **Cost** | Cheapest. One database and one compute for everyone; a company costs a few rows. | Same compute as pool, but thousands of schemas bloat the catalog. Neon notes it doesn't save money compared with separate databases. | Highest per company: a database, usually its own compute and its own Hyperdrive config. Neon's scale to zero makes an idle project nearly free, so the cost is mostly operational. |
| **Migrations** | One migration, run once. | The same migration runs once per schema; a failure halfway leaves companies on different versions. | The same migration runs once per database. Needs a runner that loops over every database and records each one's version (Neon suggests a catalog with `schema_version`). |
| **Noisy neighbours** | One company's heavy queries slow everyone on the shared compute. Mitigate with per-company limits and indexes on `(org_id, ...)`. | Same shared compute, so the same problem. | Solved: a spike in one company's database doesn't touch the others. |
| **Backups and restore** | Point-in-time restore covers the whole database, so you can't roll back one company without rolling back all. A single company's export or deletion is by `org_id`, through the reader role with the company set. | Dump or drop one schema. Neon says this model limits what instant PITR can do. | Per-company PITR and backups ("without risking disruption to your entire fleet"). Export or deletion means dumping or dropping the database. |
| **Compliance and residency** | All companies share one region and one database. A contract that asks for data in one country, or for physical separation, can't be met. Neon notes compliance gets harder as companies are added. | Same region and database as everyone else. | A Neon project can be placed in a chosen region, and separation is physical: the easiest model to defend in an audit. |

## 2. Decision

**Every company starts in the shared tier: shared schema with row-level security.** It is the cheapest model, needs one migration run, and keeps the second guard: Postgres itself hides other companies' rows even if a query forgets its filter. Step 6 already built it (migrations 0006 and 0007, `forTenant` in `src/db/client.ts`, the connector role without `BYPASSRLS`, Hyperdrive caching off).

**An enterprise tier gets a dedicated Neon database**, chosen per company and only for a reason we can write down (lesson 19.7): a contract that requires data in one country, a size or load that would slow everyone else, its own backup or restore schedule, or a demand for physical separation.

**We don't use schema per tenant.** It costs about what separate databases cost, has the weakest guard (`search_path` instead of RLS), still needs per-tenant migrations, and gives none of the silo's benefits (own compute, region, PITR).

Rules that come with the decision:

- **The dedicated database runs the same numbered migrations**, including `org_id` on every table and the RLS policies. Code never branches on tier, and RLS stays as defence in depth inside the dedicated database too.
- **Tools never know the tier.** One tenant router turns the tenant context into a database connection. Tools keep calling `forTenant`.
- **Production enterprise = its own Neon project** (own region, compute and PITR). **In the bootcamp** I use a second Neon database on my own account to prove the routing and the migration fan-out. If it is a second database in the same project, it shares compute, region and PITR with the shared tier, so it shows the mechanics but not the noisy-neighbour or residency benefits. I'll note which I used in `NOTES.md`.
- **Adding an enterprise company needs a deploy**, because each dedicated database gets its own Hyperdrive binding in `wrangler.jsonc`. The router only accepts binding names from a fixed list, never a name read from data as-is.
- **What stays shared for every tier:** sign-in data (Better Auth's users, organizations and members) lives in the one D1 database. A dedicated Neon database doesn't move a company's user names and emails. A residency contract would need that solved as well; I note it as a known limit.
- **Moving a company between tiers** is a planned operation: freeze its writes, copy its rows by `org_id` through the owner scripts, check row counts on both sides, switch its catalog row, delete the old rows, and prove as the owner that none are left (lesson 19.11). Not built in this step.

## 3. Where the tenant comes from

Unchanged from step 4, and the only source (lesson 18.10):

1. At connect time the user signs in and, if they belong to more than one company, picks one (`postLogin` in `src/auth/auth.ts`, page `/select-company`). The choice is re-checked against their memberships.
2. The chosen company goes into every access token as the `org_id` claim (`customAccessTokenClaims`). A token speaks for one company for its whole life; to work in another, the user reconnects.
3. On every `/mcp` request the guard (`src/auth/guard.ts`) checks the token, then reads the user's **current** membership and role from D1. A removed or demoted user loses access on the next call, not when the token expires.

The company never comes from a tool argument, a header, a URL, a cursor or the model's text.

## 4. Every place this server touches company data, and the plan

The server has fifteen tools, **no resources and no prompts**, and one KV namespace (the settings cache, 4.5). Nothing keeps a company in module-level state.

**Status.** Done: the tenant module (`src/tenant/`), every tool registered through `registerTenantTool` with strict inputs, the cursor bound to its owner, the per-call log line, the `list_company_members` log fix, the tenants catalog (migration 0008) and the tenant router (`src/tenant/router.ts`), `npm run neon:migrate:all`, the company tools (`list_my_companies`, the settings tools on migration 0009 with the KV cache, `invite_member`, `remove_member`) and the `/accept-invitation` page. Still to do: the error-log fields in 4.6.

### 4.1 Request context

| Where | Today | Plan |
| --- | --- | --- |
| `src/auth/guard.ts` | Checks the token, then calls `resolveTenant` | **Done.** `src/tenant/resolve.ts` returns a branded, read-only `TenantContext { orgId, userId, role, tier, requestId }` or a refusal (403). Membership and role are read from D1 on every request. `requestId` is a fresh UUID. `tier` and `dbBinding` come from the tenants catalog on every request; a company with no row, or a row naming a binding not in `src/tenant/databases.ts`, is refused with a 403 (fail closed, lesson 19.11). |
| `src/tenant/context.ts` | Replaces `src/auth/identity.ts` | **Done.** `requireTenant(ctx)` and `currentTenant()`, both from one Zod schema. The schema is branded, so only the guard's parse makes a `TenantContext`; a hand-built object doesn't type-check. |
| `src/tenant/tool.ts` | – | **Done.** `registerTenantTool` hands every tool `(args, tenant, ctx)`, refuses to register a tool whose input isn't `z.strictObject`, and writes the per-call log line. A test checks no tool calls `server.registerTool` directly. |
| `src/tenant/keys.ts` | – | **Done.** `tenantKey`, `tenantObjectName` and `TenantEnvelope` (see 4.5 and 4.8). |
| `src/index.ts`, `src/server.ts` | Server built fresh per request; no tenant state | No change. The handler stays at module level because it holds no request data. |

### 4.2 Tools

| Tool | Data | Today | Plan |
| --- | --- | --- | --- |
| `list_company_members` | D1 `member` and `user` | **Done.** `orgId` and `role` from the tenant context; its error log now writes only the error code (it used to write `String(error)`, and a D1 message can quote values). | – |
| `describe_schema` | Neon, row counts | `forTenant` → `describeTables(db, orgId)` | Unchanged call; `forTenant` routes by tier. |
| `answer_business_question` | Neon | `forTenant` → `runQuestion(..., orgId, ...)` | Same. |
| `compare_designs` | Neon, staging and normalized tables | `forTenant` → `flatRowCount`, `runQuestion`, `findAnomalies` | Same. |
| `list_orders` | Neon | **Done.** The cursor carries `{ d, id, o: orgId, u: userId }` and is refused for any other company or user, with the same text as a broken cursor (lessons 18.12 rule 4, 19.10 rule 2). | Routing only. |
| `get_sales_summary` | Neon | `forTenant` → `salesSummary` | Same. |
| `create_order` (write) | Neon | `forTenant` → `createOrder` | Same. The write lands in whichever database the router picks, still under RLS `WITH CHECK`. |
| `list_my_companies` | D1 `member` and `organization` | **Done** (`src/company/members.ts`). Lists only the caller's own memberships, by `userId` from the token, with name, role and which one this connection works in. No company IDs reach the model. Its text says to disconnect and reconnect to work in another company: no tool changes the company a token speaks for. | – |
| `get_company_settings` / `update_company_settings` | Neon `company_settings` (RLS, migration 0009) + KV cache | **Done** (`src/company/settings.ts`, queries in `src/sales/settings.ts`). Any member reads; only an admin updates (an error result with one plain sentence, `ADMIN_ONLY_MESSAGE` in `src/tools/errors.ts`, for a member, checked from `TenantContext.role`). Reads and writes go through `forTenant`. Cached under `tenantKey(ctx, "settings")`; the update clears the key after its transaction commits. A company with no row is refused (no shared default). | – |
| `update_company_playbook` | Neon `company_playbook` (RLS, migration 0012), read by the `company-playbook` skill | **Done** (`src/company/playbook.ts`, queries in `src/sales/playbook.ts`, rendering in `src/skills/playbook.ts`). Admin only (an error result with one plain sentence, `ADMIN_ONLY_MESSAGE` in `src/tools/errors.ts`, for a member, from `TenantContext.role`). The skill is built per request from the caller's own row, with the company from `requireTenant(ctx)`, never the URI; a company with no row has no skill and its URI answers like an unknown one. Cached under `tenantKey(ctx, "playbook")` and cleared after the update commits. | – |
| `invite_member` / `remove_member` | D1, through Better Auth's organization adapter | **Done** (`src/company/members.ts`). Better Auth's `/organization/*` endpoints expect a signed-in browser session, not the connector's OAuth token, so the tools write through the plugin's own adapter (`getOrgAdapter` with the plugin's options). The adapter checks no roles, so each tool checks `TenantContext.role` itself (an error result with one plain sentence, `ADMIN_ONLY_MESSAGE` in `src/tools/errors.ts`, for a member) and the module asserts it again. The organization ID is always `tenant.orgId`; the tools take an email, never an ID. `invite_member` returns an `/accept-invitation` link (the server sends no email); a repeat call returns the same pending invitation. `remove_member` refuses the caller's own address, cancels the person's pending invitations to this company, and the guard's membership check refuses their very next call. | – |
| `search_sales_policy` / `find_products` / `add_policy_document` | Neon `policy_passages`, `policy_documents` and `products.description_embedding` (RLS, migration 0010) | **Done** (`src/search/`, `src/tools/`). The two search tools are read-only: they embed the question in the Worker first (outside the transaction), then run one `forTenant` query ordered by cosine distance, filtered by `org_id`, by the embedding model and by a similarity threshold, and abstain below it. `add_policy_document` is admin only (an error result with one plain sentence, `ADMIN_ONLY_MESSAGE` in `src/tools/errors.ts`, for a member, from `TenantContext.role`): it splits the text into one passage per rule, embeds, then deletes the old version of that document and inserts the new one in one `forTenant` transaction. Too-large, rule-less and embedding failures change nothing. No input takes a company. | – |

**Done for all fifteen:** every input is `z.strictObject`, so an `org_id`, `orgId`, `user_id` or `userId` argument is refused, not ignored. `test/tenancy/access.test.ts` tries each one on every tool and checks `tools/list` shows no such field and `additionalProperties: false`.

Every tool keeps the explicit `WHERE org_id = $1` in `src/sales/` and `src/search/queries.ts` as well as RLS (defence in depth), and `test/query-check.test.ts` keeps checking it.

### 4.3 Database access

| Where | Today | Plan |
| --- | --- | --- |
| `src/db/client.ts` `forTenant` | One `HYPERDRIVE` binding; takes the `TenantContext` (was the handler's `ctx`); `BEGIN`, `set_config('app.tenant_id', $1, true)`, run, `COMMIT` | **Done.** Asks the tenant router (`src/tenant/router.ts`) for the connection string: shared tier → `HYPERDRIVE`; enterprise → the binding in the context, from the fixed list in `src/tenant/databases.ts`; a missing binding throws, never falls back to shared. Still sets the company per transaction in **both** tiers, through one private helper. Still the only file that imports `pg` or opens a transaction. `test/tenancy/router.test.ts` checks no file in `src/tools/` or `src/sales/` mentions the tier, a binding or the router. |
| `withClient` | Opens a client with no company | Stays private to the database module; tools can't call it. |
| Tenants catalog | **Done** (migration 0008, `readTenantCatalog`, `npm run tenants:set` / `tenants:list`) | `public.tenants (org_id PK, tier 'shared' or 'enterprise', db_binding NULL or a binding name, CHECK that they agree)` in the shared Neon database, under the same RLS policy, so the connector can read only the caller's own row. Written only by an owner script. |
| `company_settings` | **Done** (migration 0009) | One row per company, `org_id` the key, RLS forced. The connector has `SELECT` and `UPDATE` on the four value columns only (not `org_id`, no `INSERT` or `DELETE`). The row is created at onboarding by `npm run tenants:set`, in the database the company's data lives in; the migration backfills shared-tier companies. A company with no row is refused, never given a default. |
| `policy_documents`, `policy_passages` | **Done** (migration 0010) | One row per document and one per rule, each with `org_id`; the 1,024-number embedding and its model name sit on the passage row itself, never in a separate table. RLS forced with `USING` and `WITH CHECK`. The connector has `SELECT, INSERT, DELETE` only (admins replace a document); `products` stays `SELECT` only and its description embeddings are written by the owner script. The same migration runs in every dedicated database. |

| `company_playbook` | **Done** (migration 0012) | One row per company, `org_id` the key, RLS forced with `USING` and `WITH CHECK`. The connector has `SELECT`, `INSERT` and `UPDATE` on the value columns only: no `DELETE`, no `TRUNCATE`. Values are plain data the admin typed (target, terms up to 1000 characters, up to 8 sign-off steps); the skill renders them as quoted data, never as instructions. A company with no row has no playbook skill. Run across every tenant database with `npm run neon:migrate:all`. |

### 4.4 Resources and prompts

None today. The rule for any added later (the `ui://` widgets in step 9, the skills in step 10): read the company with `requireTenant(ctx)` (or `currentTenant()` in a callback that gets no context, such as autocomplete), never from the URI, and return caller-dependent list and read results with `cacheScope: "private"`. A URI naming another company's record answers exactly like a URI naming nothing (lesson 19.10, rule 2).

### 4.5 KV

**Done.** One namespace, `learn-mcp-step-11-settings` (binding `SETTINGS_CACHE`), only for the settings cache. Every key is built with `tenantKey(ctx, ...parts)`, which returns `org:<orgId>:...` from the verified context and rejects a part containing `:`. No code writes a KV key by hand. A cached value also carries its `orgId` and is ignored unless it matches the caller's, so a key bug alone can't serve one company another's settings. Entries live 5 minutes.

### 4.6 Logs

| Where | Today | Plan |
| --- | --- | --- |
| `src/db/client.ts` | `db_error`, `db_close_error` with the error code only | Add `orgId` and `requestId` from the context, still no message. |
| `src/tools/errors.ts` `storageError` | `tool`, `code`, `table`, `constraint` | Add `orgId`, `userId` and `requestId`. |
| `list_company_members` | `String(error)` | Error code only (see 4.2). |
| Every tool call | **Done** (`registerTenantTool`) | One audit line per call: `orgId`, `userId`, `requestId`, tool, outcome, duration. Never the token, the arguments, rows, SQL or connection strings (lesson 18.12, rule 6; lesson 19.10, rule 6). |

### 4.7 Errors shown to the model

Not-found answers must be identical whether a record belongs to another company or doesn't exist (lesson 19.10, rule 2). RLS already hides other companies' rows, so `create_order`'s "customer not found" can't tell them apart; the new settings and member tools must keep it that way (for example, `remove_member` answers the same for a user in another company as for an unknown user).

### 4.8 Scripts, seed and background work

| Where | Today | Plan |
| --- | --- | --- |
| `scripts/neon-migrate.ts`, `db/migrate.ts` | Owner connection to one database from `NEON_MIGRATE_URL` | **Done:** `npm run neon:migrate:all` (and `neon:status:all`) checks every tenant database first, then applies the same migrations to each, shared first, stopping at the first failure and printing each database's version. Owner strings come from `.env` (`NEON_MIGRATE_URL` and `NEON_MIGRATE_URL_<binding>`); it refuses to start if one is missing. The single-database scripts take `-- --db <binding>`. |
| `scripts/neon-connector.ts` | Creates the connector role on one database | Run per tenant database, so each dedicated database has its own connector role without `BYPASSRLS`. |
| `db/seed.ts`, `scripts/neon-seed.ts` | Sets the company per transaction | Unchanged; seed the dedicated company into its own database. |
| Queues, Workflows, tasks, events | Queues from step 12 (4.8.1), Workflows from step 13 (4.8.2) | **Done:** the `TenantEnvelope { orgId, userId, requestId }` type and `tenantObjectName(ctx)` for Durable Objects now, with unit tests, so steps 11 to 15 use them from the start. Handlers will re-check membership and role before each consequential action. |

### 4.8.1 The order-imports queue (step 12)

`bulk_import_orders` sends CSV rows to the `learn-mcp-step-18-order-imports` queue, and the same Worker consumes it and its dead-letter queue (`src/imports/`).

- **Envelope.** Every message carries `TenantEnvelope { orgId, userId, requestId }`, built by `tenantEnvelope(ctx)` from the verified context. The tool has no company or user argument.
- **Company check.** The consumer looks the import up under row-level security in the envelope's company. If that company doesn't have it, or someone else started it, the message is dropped and nothing is written, not even a refusal, so a forged message can't stop another company's import.
- **Authority at run time.** Before each message is written, `resolveForWork` (`src/tenant/resolve.ts`) reads the starter's membership and role from D1 again. Removed or no longer an admin: the import is marked `refused` with the reason and the remaining messages write nothing. Rows already imported stay.
- **Database.** Orders are written through `forTenant`, so the tenant router picks the company's database and row-level security applies. `imports` and `import_rows` (migration 0013) carry `org_id` under the same forced policy as every business table.
- **Idempotency.** A row's outcome goes in `import_rows`, primary key `(org_id, import_id, row_no)`, in the same transaction as its order. A message delivered twice finds its rows and changes nothing.
- **Dead-letter queue.** Its consumer acts for no person, so it checks no role. It only marks the rows of an import that company really has as failed.
- **Status.** `get_import_status` returns only imports the caller started, in the caller's company. Another user's import and one that doesn't exist get the same answer.
- **Logs.** One line per message: company, user, request, import ID, outcome and counts. Never the rows.
- **Tests.** `test/imports.test.ts`, `test/import-consumer.test.ts` and `test/import-status.test.ts`: a message for another company writes nothing, removal and demotion mid-import refuse the rest, and a batch delivered twice makes no duplicates.

### 4.8.2 The sales report Workflow (step 13)

`start_sales_report` starts the `generate_sales_report` Workflow (`learn-mcp-step-18-generate_sales_report`; class `SalesReportWorkflow` in `src/reports/`), bound as `SALES_REPORT`. The year comes from the run's params, chosen when the run starts (default: the last full year). It builds a year-end report in steps, then waits for an admin to approve it with `approve_report` before it publishes.

- **Envelope.** The Workflow's params carry `TenantEnvelope { orgId, userId, requestId }` and the year, built by `tenantEnvelope(ctx)` from the verified context. No tool has a company or user argument. The report's ID is the instance ID.
- **Company check.** Every step reads the run's row under row-level security in the envelope's company and stops, returning a stop instead of throwing, if that company doesn't have it or someone else started it. `get_report_status` and `approve_report` look the report up in Neon **before** the ID reaches `env.SALES_REPORT.get(id)`: instance IDs are global to the Worker, so an ID must never be passed on unchecked. Another company's report and one that doesn't exist get the same answer.
- **Authority at run time.** Every step re-reads the starter's membership from D1 (`resolveForWork`). The one consequential action, publishing, also reads the **approver's** role (`currentRole`) and does so in the same step as the write, because a step's result is cached and a separate check would replay a stale yes. The starter no longer a member, or the approver no longer an admin: the report is marked `refused` with the reason and nothing is published.
- **Approver.** Sent in the event by `approve_report`, from the verified token (admins only). A tool input can't name one.
- **Database.** `sales_reports` and `sales_report_lines` (migration 0014) carry `org_id` under the same forced policy as every business table, and are written through `forTenant`, so the tenant router picks the company's database. Steps pass each other only small totals; the data goes in the ledger (a saved step result is capped at 1 MiB).
- **Idempotency.** The ledger's key is `(org_id, report_id, month, kind, key)` and rows are upserted, so a retried step writes the same rows. Status changes only move a run that is still going.
- **Visibility.** Any member of the company can read its reports (the figures are what `get_sales_summary` already shows them, and an approving admin must be able to read a report someone else started). Only admins approve.
- **Logs.** One `report_step` line per step attempt: company, user, request, report, step, outcome and duration. Never the rows, the figures or an error's message. A step that runs out of retries is recorded in words a user can act on, never the raw error.
- **Tests.** `test/reports.test.ts`: removal and demotion before publishing refuse the report, another company's calls look like a made-up ID, a month added twice leaves the same rows, and a month that fails once is retried.

### 4.8.3 Events (step 15)

Code: `src/events/`, `src/state/event-state.ts`. Why each part lives where it does: `NOTES.md`.

- **Envelope.** Every queue message (`event`, `delivery`, `sweep`) carries `TenantEnvelope { orgId, userId, requestId }` and IDs only, never the payload, the address or the secret. No method takes a company, user or subscription ID.
- **Company check.** The consumer reads the event under row-level security in the envelope's company, so a forged message naming another company finds nothing. It then asks only that company's current members (D1), each in their own `UserState`.
- **Authority at run time.** Membership is read from D1 right before every push and every POST. Someone who has left gets nothing, all their subscriptions in that company are dropped and their streams end. `remove_member` does the same at once; the check at delivery is the safety net.
- **Database.** `public.events` (migration 0016) carries `org_id` under the same forced policy as every business table. The connector may update `published_at` and nothing else.
- **Names.** `UserState` is `org:<orgId>:user:<userId>`. The cached placement's KV key is `org:<orgId>:placement`, and its value carries the company's ID and is ignored if it doesn't match.
- **Cached placement.** Only a request routed to `events/stream` uses it. That route serves no other method, so the cache can't reach a tool. Membership is never cached.
- **Addresses.** https only, public names only, looked up before every send, redirects not followed, and confirmed by a signed challenge before anything is sent.
- **Fallback tool.** `list_recent_events` reads `public.events` through `forTenant`, in the company of the verified token. It takes no company or user argument.
- **Logs.** One line per request and per message: company, user, request, event ID and outcome.
- **Tests.** `test/events.test.ts`, `test/events-webhook.test.ts`, and `test/events-recent.test.ts`, where one company's event is looked for through the tool, poll, push and webhook of another, and repeated deliveries send nothing more.

### 4.9 Tests

Existing tests (`isolation`, `data-matrix`, `query-check`, `roles`) stay. New `test/tenancy/` with one shared-tier and one dedicated-tier company tries, as company A, to reach company B through every tool: guessed order IDs and cursors, KV keys, a query with its `WHERE` removed, a token for a company the user doesn't belong to, an `org_id` slipped into arguments, and access after removal or demotion. Every attempt must fail.

## 5. Known limits

- Sign-in data (D1) is shared by every tier (see section 2).
- In the bootcamp the dedicated database may share a Neon project with the shared tier (see section 2).
- Timing differences between "not yours" and "doesn't exist" are accepted at this size and not tested (lesson 19.10, rule 7).
- **Invitations and email.** The server sends no email, so it can't prove anyone owns an address, and anyone can sign up with any address. So an invitation is accepted only by a signed-in user whose email matches it **and is verified** (`requireEmailVerificationOnInvitation: true` in `src/auth/auth.ts`; Better Auth's `/organization/accept-invitation` checks both). Without the verified check, whoever registered the invitee's address first could take the invitation. Because nothing sends a verification email, no account is verified on its own: an operator marks an address verified by hand, after checking it outside Stockroom (the admin who invited them can vouch). Until email sending exists, that manual step is part of every invitation. The admin passes the accept link on themselves; it is not secret on its own, since only the verified invitee can use it. Invitations expire after 48 hours, and a company has at most 100 pending. An account created from the invitation link gets no personal company (`src/auth/auth.ts` checks the invitation: pending, unexpired, same email). If it never accepts, the next connection after the invitation ends gives it one.
- **Better Auth's own organization endpoints** answer to any signed-in browser session under Better Auth's role checks, not ours. Step 16 switches them off (`DISABLED_ORGANIZATION_PATHS` in `src/auth/auth.ts`), except the five the sign-in pages use: `/organization/list`, `/organization/set-active`, `/organization/get-invitation`, `/organization/accept-invitation` and `/organization/reject-invitation`. Sign-up still creates the personal company, because that is a server-side call, and the member tools still write through the plugin's adapter. SECURITY.md R10.
- **Removal.** A removed member's tokens and refresh tokens are not revoked; they are refused on the next request because the guard reads membership from D1 every time. Their account and other companies are untouched.
- **Settings cache.** KV is eventually consistent: after an update, another Cloudflare location may serve the old settings for up to about a minute. The update clears the key after its commit, so a read in the same location sees the new values at once.
- **Webhook addresses.** A Worker can't pin the IP address it checked, so a name that changes between our lookup and the send could still point somewhere private.
- **Poll cursors** hold a position from a sequence shared by every company in the database, so gaps hint at how busy the whole server is. They never show whose events those were.
- **Streams and tier moves.** The placement cached for `events/stream` can be an hour old. A stream reads no business rows, so a stale one opens the same stream.
- **Big companies.** An event is offered to at most 150 members; a log line says when there are more.
- **Currency** is a label: changing it doesn't convert stored amounts, and the sales tools still report US dollars.

## 6. Per-company single sign-on (optional prompt 6)

One company's own OIDC identity provider (Okta, Microsoft Entra ID and the like) is linked to its organization with Better Auth's `@better-auth/sso` plugin (`src/auth/auth.ts`). Staff who choose **Or sign in with your company** on `/sign-in` and give their work email go to that provider, and come back as members of that company.

**How it works.**

1. **Linking is an onboarding step done by Stockroom, not by the company.** `npm run sso:link` (`scripts/sso-link.ts`) reads the provider's discovery document, checks its issuer is exactly the one given, and writes one `ssoProvider` row that names the company (`organizationId`) and the company's email domain. It writes nothing unless the named owner is an admin of that company and no other provider claims the domain. The client secret comes from `SSO_CLIENT_SECRET` in `.env`, never the command line. `npm run sso:unlink` removes the row.
2. **The plugin's registration endpoints are disabled** (`/sso/register`, `update-provider`, `delete-provider` and the domain-verification pair, in `DISABLED_AUTH_PATHS`, plus `providersLimit: 0`). The plugin would let any org admin register one, but here every user is the admin of their own personal company, so that check protects nothing: anyone could register a provider claiming `@bigcustomer.com` and catch that company's staff when they sign in by email.
3. **Sign-in carries the AI app's request through the provider.** The page posts `/sign-in/sso` with the signed `oauth_query`; Better Auth's OAuth provider keeps it in the SSO state and, when the callback sets the session, resumes the authorization: company picker (if needed), consent, token. The token still carries one `org_id`, and the guard still re-reads membership and role on every `/mcp` request (section 3).
4. **Membership as member.** On every SSO sign-in the plugin adds the user to the provider's company with `defaultRole: "member"`, **only if they aren't a member yet and have no pending invitation there**. So an existing admin stays admin, an invitation's role wins over the default, and SSO never promotes or demotes anyone. Promotion is still an admin's job.
5. **No personal company for SSO staff.** The `user.create` hook skips the personal company when the user is created inside an SSO callback (`isSsoSignIn`), so a new hire has exactly one company and goes straight to consent.

**How this differs from step 4's SSO prompt.** Step 4 made SSO an *identity* feature: a company could register its provider and its staff could sign in with company accounts, but nothing required a provider to be tied to a tenant, and every new user still got a personal company, so where a person's data went was decided by whatever company they picked or were invited to. (I skipped that optional prompt in step 4, so this step is the first SSO in my server.) Here the provider is bound to **one organization**, signing in through it **creates the membership** in that company, linking is an operator action rather than self-service, and the result feeds the tenant context: the company still comes only from the token's `org_id` and the membership row, never from which provider someone used.

**Someone in two companies.** SSO decides *who* a person is; membership decides *where* they can work, and the token decides *which one this connection is for*.

- If an Acme SSO user is also invited to Globex (and accepts), they have two memberships. Each time they connect, the company picker (`postLogin` in `src/auth/auth.ts`) asks which one this connection is for, checked against their memberships, and the token speaks for that one company for its whole life. To work in the other, they reconnect and pick it. Their role is per company: member at Acme by SSO, whatever Globex invited them as.
- Signing in through Acme's provider does **not** give access to Globex's data, and doesn't stop them choosing Globex: the provider only proved their identity. If Globex requires its own SSO, that is a rule we don't enforce yet (see the limits below).
- A domain can be linked to only one company (the link SQL refuses a second), so sign-in by email never has to guess. The plugin's domain-based auto-join (with `domainVerification`) also skips a domain mapped to more than one company.

**Limits and decisions.**

- **Removal and SSO.** `remove_member` deletes the membership, and the guard refuses the next call. But if the person still works at the company and signs in through its provider again, the plugin adds them back as a member. Real offboarding happens at the company's identity provider (disable the account); `remove_member` alone only works for people who no longer have an account there. Blocking re-provisioning would need a "removed" list checked in the plugin's `resolveUser` hook, which I'll add if a client asks.
- **Existing password accounts.** A person who already signed up with a password and the same email isn't linked automatically to the SSO identity (we don't set `trustEmailVerified` or trusted providers, since that is how account takeovers happen), so their company sign-in fails with an error on `/sign-in`. They keep using their password, or an operator links the accounts after checking.
- **No domain verification yet.** With `domainVerification` on, a provider works only after the company proves its domain with a DNS TXT record. Bootcamp test providers use domains we don't own, so it is off; since only the operator can link providers, the risk is a mistake by Stockroom, not an attack. Turn it on for real customers.
- **"This company signs in only through SSO" is not enforced.** A company's staff could still create password accounts and be invited. Enforcing it would refuse password sign-in for that domain.
- **The client secret is stored in D1** inside `oidcConfig`, as the plugin itself stores it. D1 holds sign-in data only and is read only by the Worker.
- **What the tests cover** (`test/sso.test.ts`): registration refused through the API, the link SQL's owner and domain checks, input validation, and that `/sign-in/sso` sends a linked company's staff to their provider with PKCE and the signed OAuth query (and refuses a tampered one). The callback itself (member role, no personal company, the resumed OAuth flow) needs a real provider and is checked by hand.

## 7. Test results

**Run on 2026-12-10 with `npm test`: 18 test files, 394 tests, all passed** (728 seconds, against a fresh Neon test branch that the run creates, migrates and deletes). The cross-tenant suite is `test/tenancy/cross-tenant.test.ts`, with 108 tests. The other files in `test/tenancy/` (`access`, `company`, `helpers`, `router`) and the older `isolation`, `data-matrix`, `query-check` and `roles` files keep passing beside it.

**The two companies.** **A** is shared-tier: its rows are in the shared database. **B** is dedicated-tier (`HYPERDRIVE_ENTERPRISE_1`): its rows are in its own database. B also has *stray* rows under its own `org_id` left in the shared database, as a half-finished tier move would leave them, so in the shared database only row-level security stands between A and B's rows. Each company has marked rows (`ZZ-TENANT-A`, `ZZ-TENANT-B`, `ZZ-STRAY-B`) and its own order numbers.

**What counts as a leak.** A reply (text, structured content or error) leaks if it contains anything of the other company's: a marked name, an order number, its company ID, its admin's user ID or email, or its company name. The caller's own input repeated back ("no orders match ZZ-TENANT-B") isn't a leak. The first run counted it as one, so 12 tests failed; the check now skips text the caller sent. Every `list_orders` search aimed at the other company must also come back with no orders.

**Positive controls.** Each group first shows that the same kind of call finds the caller's own marked data, so a test can't pass just because nothing works.

| Attempt | What was tried | Result |
| --- | --- | --- |
| Every tool, A against B | 10 tools, 30 calls in all: every named question, every comparable design, every summary group, and `list_orders` searched by B's name, email, order number and product. Also `create_order` for B's customer and product, and `remove_member` of B's address. The other two tools, `update_company_settings` and `invite_member`, are in the writes row below | **Blocked.** Nothing of B's in any reply |
| Every tool, B against A | The same 30 calls, from the dedicated company aimed at the shared one | **Blocked** |
| Writes aimed at B | `create_order` with B's customer and product; `update_company_settings`; `remove_member` of B's admin; `invite_member` of B's admin | **Blocked.** `create_order` answers word for word as for a customer that doesn't exist, and B's order count doesn't change. B's settings stay JPY, April. `remove_member` answers as for an unknown address, and B's admin keeps access. The invitation is to A only |
| Guessed order IDs | A cursor A writes itself, positioned just past B's internal order ID; a cursor naming B as owner; B's internal customer and product IDs given as names; B's order number and order ID in every `list_orders` filter | **Blocked.** The forged cursor pages through A's orders only. A cursor naming B is refused with the same text as a broken one. The IDs find nothing |
| Resource, note and prompt URIs | `resources/list`, `resources/templates/list`, `prompts/list`; `resources/read` of `note://org:<B>:notes:1`, `notes://<B>/1`, `stockroom://orgs/<B>/orders/<id>`, `stockroom://orders/<B's order no>`, `ui://stockroom/orders?org_id=<B>`; `prompts/get` with `org_id: <B>` | **Blocked.** The server has no resources or prompts (4.4), so the lists are empty or refused. Every URI naming B gets the same status and error code as a URI naming nothing |
| KV keys | Every key's prefix against its value's company; `tenantKey` with a part like `x:org:<B>:settings`; B's settings planted under A's key; A's update and B's cache | **Blocked.** Every key starts with `org:<its own company>:`. A part with `:` is refused. A's planted entry is ignored and A's own settings are read from Neon. A's update clears only A's key |
| `WHERE` removed (RLS) | `SELECT org_id FROM` all 8 tables with no filter, through the real `forTenant`. `list_orders`' real page query with `o.org_id = $1` cut out. Each as A in the shared database, as A mis-routed to B's database, as B in the shared database, and with no company set in B's database | **Blocked.** In the shared database A sees only A's rows, never B's strays, and the unfiltered page is identical to the filtered one. Mis-routed to B's database, A sees no rows in any table. B in the shared database sees only its own strays. With no company set, nothing at all |
| Switching to a company the user isn't in | A's admin, with two companies so the picker shows, picks B; skips the choice; edits a token's `org_id` to B; `list_my_companies` | **Blocked.** Picking B is refused at `/organization/set-active` and no token is issued. Skipping never lands on B. The edited token gets **401**. No tool lists B or switches company. Picking A works (the positive half) |
| Access after removal | Erin is a member of both A and B, with a token for each. B's admin removes her, then A's admin removes her | **Blocked.** Her B token gets **403** on the next `tools/call` and `tools/list`. Her A token still works and still shows only A. She can't reconnect to B. After removal from A, her A token gets 403, and with no company left she can't connect at all |

**What the suite doesn't prove.** It runs in the Workers runtime against a Neon test branch, not against the deployed Worker and its Hyperdrive configs. The dedicated database there is a second database in the same test branch, so it proves routing and RLS, not physical separation (section 2). Timing differences aren't tested (section 5).
