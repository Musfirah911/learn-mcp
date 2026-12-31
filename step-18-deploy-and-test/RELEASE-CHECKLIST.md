# Release checklist

## 1. Version and changelog
- [ ] Set the version in `package.json` and `src/server.ts` (both say 0.1.0)
- [ ] Add an entry to `CHANGELOG.md`: date, version, commit, what changed

## 2. Staging
- [ ] CI is green up to `step-18-staging-checks`
- [ ] Cross-tenant check 12 of 12
- [ ] `TEST-PLAN.md`: section 1 passes in all three apps
- [ ] The 10 gate prompts (`TEST-PLAN.md`) run by hand on staging. Record them in `evals/release.json` (copy `evals/release.template.json`). 10 of 30 is enough only while the tool definitions are identical to step 17's

## 3. Answers, browser and evidence
- [ ] Second seeded company: open `https://learn-mcp-step-18-staging.mirealliora.workers.dev/sign-in`, create `oracle2@example.com`, run `node scripts/seed-staging.ts --email oracle2@example.com`, book a Metro DIY order dated 28 December 2026 in it (oracle Q10)
- [ ] `VERIFY_BASE_URL=https://learn-mcp-step-18-staging.mirealliora.workers.dev node scripts/verify-oracle.ts`: 10 of 10
- [ ] `VERIFY_BASE_URL=https://learn-mcp-step-18-staging.mirealliora.workers.dev npm run verify:browser`
- [ ] Update `VERIFICATION.md` for the commit being released (it still covers step 17)

## 4. Approval
- [ ] `REVIEW.md` run on this commit; no blocking finding open
- [ ] Production secrets set. `REQUEST_STATE_SECRET` is a new value (both are in `.env.production.secrets`)
- [ ] Step 17 has no unfinished imports or reports
- [ ] I approve `step-18-deploy-production`

## 5. Rollout
- **First release:** there is no earlier version, so it goes to 100%. Fallback: the step 17 URL.
- **Later releases:** CI's `cf deploy` also sends 100% at once. A gradual rollout needs a CI change first (upload a version, then split): approve that in `plan.md`. By hand:
  `npx cf workers deployments create --worker learn-mcp-step-18 --strategy percentage --versions '[{"version_id":"<new>","percentage":10},{"version_id":"<old>","percentage":90}]' --mode production`
- [ ] After deploying: sign in, one read, one declined write

## 6. Rollback
- [ ] Note version IDs first: `npx cf workers deployments list --worker learn-mcp-step-18 --mode production`
- [ ] Practise on staging (`plan.md` section 7) and record both IDs in `NOTES.md`
- To go back: the command in section 5 with the old ID at 100, then revert the commit
- A rollback does **not** undo database rows, KV, Durable Objects, queued messages, Workflows or sent webhooks

## 7. Watch (first 30 minutes, then next day)
`npx cf observability tail --worker learn-mcp-step-18` (see `OBSERVABILITY.md`)
- [ ] `tool_call` lines with `result: "error"`, and their `errorType`
- [ ] A rise in `auth_refused`
- [ ] `..._error` and `..._failed` lines; `import_message` with `retry` or `marked_failed`
- [ ] Slow `durationMs`; in traces, long `db.transaction` spans
- [ ] `exceededCpu` outcomes and CPU time. Known risk, staging and production: on 31 December 2026 a sign-in got a 503 (`exceededCpu`, 58 ms CPU, 1 of 122 staging requests; passing sign-ins used 222 to 265 ms). Free plan limit: 10 ms. Workers Paid removes it (`plan.md`)
