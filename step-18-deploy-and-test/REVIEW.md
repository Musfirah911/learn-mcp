# Release review rules

**Status: draft. Not approved yet.** Every release is reviewed against these rules before I approve production.

## Levels
- **Blocking:** do not deploy until fixed.
- **Important:** fix, or write down why it can wait, before approving.
- **Minor:** may wait.

A failed test or a required check that did not run is always blocking.

## Rules
1. **The plan.** The release does what the approved `plan.md` says. A change outside it is blocking until I approve a revised plan with its reason.
2. **Tenant isolation.** The company comes only from the verified token; no tool takes a company or user ID; row-level security stays forced; the cross-tenant check passes. Any leak is blocking.
3. **Permissions.** Roles are re-checked on every request and before each background action; admin tools refuse staff; destructive tools ask the person. A failure is blocking.
4. **Secrets.** None in the repository, build, logs or CI output; staging holds no production or owner string. A leak is blocking, and the secret is replaced.
5. **Architecture.** `scripts/check-architecture.sh` passes and `ARCHITECTURE.md` is true. A rule and the code it governs do not change together. A broken rule is blocking.
6. **Tools.** Schemas, descriptions and annotations match what each tool does. A wrong annotation or schema is important (blocking if it hides a write or delete).
7. **Evidence.** `VERIFICATION.md` and `evals/release.json` name the commit being released, and the code has not changed since. A mismatch is blocking.

## After a fix
Run the affected checks again and update the evidence.

## Findings
| # | Level | Rule | Finding | Fixed in |
| - | --- | --- | --- | --- |
