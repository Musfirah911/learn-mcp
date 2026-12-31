# Step 18 production plan (29 December 2026)

Staging stays in the current Cloudflare account, with no D1 and no Hyperdrive. Sign-in data and business data are in Neon, over direct connections. Free plans only; no resource of an earlier step is deleted or changed.

**State (30 December 2026):** modes, scripts, CI jobs, eval gate, Postgres sign-in for staging (`src/db/stores.ts`), `scripts/setup-staging.ts`, `scripts/cross-tenant-prepare.ts` and `scripts/cross-tenant-staging.ts` are written, and CI runs the check. `setup:staging` has run; the staging KV namespace and the four queues exist. Staging is not deployed yet, so prepare and check have run only against the local Worker.

**CPU test result, accepted:** 18 successful staging requests used 87 to 158 ms of CPU (median 96.5 ms), all over the Free plan's 10 ms limit, though none was cut off. The two 404s never reached the Worker. Step 17 already behaves the same way: its sign-ins used 15 to 257 ms (median 128.5 ms). A request could still be cut off on the Free plan.

## 1. Modes (`cloudflare.config.ts`)

A missing or unknown mode throws. `test` (Vitest) is the same as development.

| | development | staging | production |
| --- | --- | --- | --- |
| Worker | local only | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Sign-in data | local D1 | own database on the Neon `staging` branch | step 17's `learn-mcp-step-13-auth` (D1) |
| Business data | `.env` strings | Neon, direct, Worker secrets | step 17's two Hyperdrives |
| KV | local | `learn-mcp-step-18-staging-settings` | step 17's |
| Queues and Workflow | local | `…-18-staging-…` | `…-18-…` |
| Durable Object | local | its own | its own |

Domain: `workers.dev`. A custom domain goes under `domains` in the production mode, with `BETTER_AUTH_URL` changed to match. Compatibility date: 2026-12-26, step 17's. The types describe production, so they don't warn that staging lacks D1 and Hyperdrive.

## 2. Production

Reuses step 17's D1, KV, Hyperdrives and Neon branches; no migrations. `BETTER_AUTH_SECRET` stays the same; `REQUEST_STATE_SECRET` is new. Users, clients, signing keys and business data are shared with earlier steps. Durable Object state, queued messages and Workflow runs stay with step 17: finish or cancel them there first.

## 3. Staging (after the CPU result)

- Neon test project `withered-mode-05760007`, new branch `staging` from the empty `production` branch: `neondb`, `stockroom_enterprise_1` and `stockroom_auth`. Made-up data and test users only.
- Business data: role `stockroom_connector` (no `BYPASSRLS`), same migrations and policies, same per-transaction company setting. The code refuses any other user. Sign-in data: its own role, which can reach no business database.
- Code to write: a Postgres path for Better Auth and our sign-in queries, and direct business connections, about 8 to 10 files. Production keeps D1 and its queries.
- `-pooler` hosts. Secrets: `AUTH_DATABASE_URL`, `STAGING_DATABASE_URL`, `STAGING_DATABASE_URL_ENTERPRISE_1`.

## 4. Known risks

- **Staging does not rehearse D1 or Hyperdrive.** A fault in either can first appear in production.
- **A Cloudflare API token for staging could also change production** (same account). Anyone who can change the workflow on `main` can use it.
- The free plan's 10 ms CPU limit, with a new TLS connection and password login per direct connection.
- Better Auth uses transactions on Postgres and not on D1.
- **Accepted:** the sign-in role can still connect to Neon's empty `postgres` system database. It holds no data of ours.
- The test project's storage and compute are shared with test runs, and its API key can reach `staging`.

**31 December 2026: a 503 in CI (run 52908951891), accepted.** The guest's `POST /api/auth/sign-in/email` on staging was stopped with `exceededCpu` ("Worker exceeded CPU time limit."): CPU 58 ms, wall 1,428 ms. It was 1 of 122 staging requests in the last 7 days. Sign-ins that passed in the same run used 222 to 265 ms (wall 1.7 to 1.9 s); the median passing request used 22 ms. The logs don't show why this one was stopped. **Production has the same risk.** Decision: stay on the Free plan and keep password hashing as it is. Workers Paid removes the 10 ms limit. The cross-tenant check waits 15 s between sign-ins and retries a sign-in only, only on a 503, at most twice, and prints it. **Watch `exceededCpu` after each release.**

## 5. CI/CD (`.github/workflows/ci.yml`)

`step-08` and `step-17` are unchanged. `step-18-test` runs on every push and pull request. On a push to `main` that changed `step-18-deploy-and-test/`: build both modes from one commit and lockfile, deploy staging, check, then deploy production after your approval. One deploy at a time per environment. Secrets come from GitHub Environment secrets, go into a temporary file for `--secrets-file`, and are never in a build.

Deploys stay **off** until the repository variable `STEP18_DEPLOY` is `true`. A failed cross-tenant check stops the release. CI secrets, in the `staging` Environment: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, `AUTH_DATABASE_URL`, `STAGING_DATABASE_URL`, `STAGING_DATABASE_URL_ENTERPRISE_1`, `STAGING_TEST_USERS`, `ANTHROPIC_API_KEY`, `EVAL_MCP_TOKEN`; in `production`: `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`; for both: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. No owner connection string goes to GitHub.

## 6. Gates before production

- **Cross-tenant**: `npm run prepare:cross-tenant` (laptop, owner strings) creates or resets the test users of two shared companies and one enterprise company, and a guest. `npm run check:cross-tenant` (CI, address and logins only) fails on any leak, skip or sign-in error, or if the guest, invited and then removed, still gets in.
- **Evals** (`npm run evals:gate`): with `ANTHROPIC_API_KEY` and `EVAL_MCP_TOKEN`, the automated run, any failed case blocks. Without the key it prints `AUTOMATED EVALS DID NOT RUN` and checks `evals/release.json` (see `release.example.json`): E01, E04, E08, E14, E16, E17, E19, E21, E26 and E28 all pass, if what a client sees of the tools and widgets (`evals/tools.json`) matches step 17's (`evals/tools.step17.json`); otherwise all 30. It also blocks if the code changed since the tested commit.

## 7. Rollback, practised on staging

Run these in this folder. Every `cf` command needs `--mode`, because the config refuses to load without one (that lock stays).

1. Before a release, note the version ID: `npx cf workers deployments list --worker learn-mcp-step-18-staging --mode staging`.
2. **Practice:** with two staging deploys done, run `npx cf workers deployments create --worker learn-mcp-step-18-staging --strategy percentage --versions '[{"version_id":"<old>","percentage":100}]' --mode staging`, make one read call, then run it again with the newer ID. Record both IDs in `NOTES.md`.
3. In production, the same commands with `learn-mcp-step-18` and `--mode production`, then revert the commit. The first release has no earlier version: send users back to the step 17 URL.

Versions: `npx cf workers versions list --worker <name> --mode <mode>`. The list command was tried on staging; the rollback command only with `--dry-run`.

**A code rollback does not undo:** database migrations or written rows, KV values, Durable Object storage, queued messages, running Workflows, sent webhooks, or deleted resources.

## 8. Your actions, in order

1. Done: the CPU test.
2. Done: `npm run setup:staging`.
3. Done: the staging KV namespace and the 4 queues.
4. Delete the CPU test Worker: `npx cf workers delete learn-mcp-step-18-staging --mode staging`. Then deploy staging, `npm run prepare:cross-tenant`, `npm run check:cross-tenant`.
5. On GitHub: Environments `staging` and `production` (you as required reviewer on `production`), the secrets in section 5, then `STEP18_DEPLOY=true`.
6. Review, commit and push in GitHub Desktop.
7. Add the contents of `.env.staging.users` as the `STAGING_TEST_USERS` secret.
8. Run the prompts on staging, save `evals/release.json`, push; do the practice rollback.
9. Approve `deploy-production`, check production, take `claude.png` and `chatgpt.png`, record defence 5, tag `step-18-done`.
