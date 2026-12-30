# ARCHITECTURE.md: the server's boundaries

These rules cover `src/` and `widgets/`. A rule and the code it governs are never changed in the same commit.

## 1. Database transactions and the tenant

Only `src/db/client.ts` may:

- import `pg` or another database driver
- run `BEGIN`, `COMMIT` or `ROLLBACK`
- set `app.tenant_id`
- use `withClient`, which connects without setting a company

**Why:** every query must go through `forTenant`, so the company is always set before any data is read. The one other entry is `readTenantCatalog`, in the same file, which reads the company's own catalog row before a tenant context exists; it sets the company the same way.

The owner scripts in `scripts/` and `db/` (migrations and seeding) are outside this rule, because the deployed server doesn't run them.

## 2. KV keys and Durable Object names

- Only `src/tenant/keys.ts` may build a KV key or a Durable Object name (any `org:` string).
- Only `src/state/stub.ts` may look up a Durable Object (`getByName`, `idFromName` and the like).
- `server:limits`, in `stub.ts`, is the one allowed fixed name.

**Limit of the check:** a search can't trace a key held in a variable back to `keys.ts`.

## 3. Secrets in `env`

| Name | May be read only in |
| --- | --- |
| `env.BETTER_AUTH_SECRET` | `src/auth/auth.ts` |
| `env.REQUEST_STATE_SECRET` | `src/tenant/tool.ts`, which hands it to the confirmation gate |
| `.connectionString` (holds a password) | `src/tenant/router.ts`, and `src/db/client.ts` for the catalog lookup |
| `ANTHROPIC_API_KEY`, `EVAL_MCP_TOKEN` | nowhere in `src/` or `widgets/`: they are for the evals script only |
| `process.env` | only `widgets/vite.config.ts`, which reads which widget to build |

The check also fails if `.dev.vars.example` has a name that isn't on the script's list, so a new secret can't be forgotten. The check reads only `.dev.vars.example`, never `.dev.vars` or any `.env` file.

**Limits of the check:**

- A search can't catch a secret read under another name, such as `env[name]`.
- It can't follow a secret passed on to another file after it is read.
- A new secret is covered only once it is on the list. A name added only to `cloudflare.config.ts` or `.env.example`, and not to `.dev.vars.example`, is not noticed.

## 4. Which folders may import which

1. `src/` may not import from `widgets/`, except `src/widgets/resources.ts` importing from `widgets/dist/`.
2. `widgets/` may import from `src/` only in `widgets/shared/types.ts`, and only with `import type` or `export type`.
3. Outside `src/tools/`, only `src/server.ts` may import a tool file. The shared helpers `errors`, `rate-limit`, `untrusted` and `validation` are open to everyone. Any new file in `src/tools/` counts as a tool file unless it is added to this list of shared helpers.
4. Only `src/db/client.ts` may import `src/tenant/router`.
5. `src/` and `widgets/` may not import from `scripts/`, the top-level `db/`, `evals/` or `test/`.

**Limit of the check:** a search can't follow an import whose path is built at run time.

## 5. No company or user ID in tool input

No field named `orgId`, `userId`, `companyId`, `tenantId` or `organizationId`, in camelCase or `snake_case`, anywhere in `src/tools/` or in the event argument schemas (`src/events/schema.ts`). The company and user come only from the verified token.

**Backstops:** `z.strictObject`, which every tool must use, refuses extra fields, and `test/tenancy/access.test.ts` checks what `tools/list` shows.

**Limits of the check:** a search misses a field under another name (such as `owner`), written in shorthand (`{ orgId }`), or in a schema defined in another folder and imported. The `tools/list` test catches imported schemas, but not other names.

## 6. Logging tool calls

1. Only `src/tenant/tool.ts` may register a tool (`registerTool` or `registerAppTool`), so no tool can skip the log line.
2. Only `src/tenant/tool.ts` may write the `tool_call` event.
3. Only `src/observability.ts`, `src/audit.ts` and `widgets/shared/errors.ts` may call `console`. Everything else in `src/` and `widgets/` uses `safeConsole`.

**Limits of the check:** `safeConsole` is open to every file, so a search can't stop someone logging a tool call under another event name, or putting arguments in a log line. `test/security-secrets.test.ts` is the backstop for leaked secrets and emails.

## Checking

Run `bash scripts/check-architecture.sh` from this folder. It fails with the rule name, file and line, and also when a folder or file is missing, a search fails or a search covers no files. Its top comment lists everything it can't catch.
