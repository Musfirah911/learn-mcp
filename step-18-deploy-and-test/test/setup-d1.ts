import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Each test file gets its own empty D1 database. Create Better Auth's tables in
// it from the same migrations that `npm run db:migrate:local` applies.
// applyD1Migrations skips migrations that already ran, so this is safe to repeat.
// On its own, this is the whole setup of the fast set (vitest.fast.config.ts), which has no Postgres.
const testEnv = env as unknown as { AUTH_DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
