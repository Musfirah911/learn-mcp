import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { inject } from "vitest";

// Each test file gets its own empty D1 database. Create Better Auth's tables in
// it from the same migrations that `npm run db:migrate:local` applies.
// applyD1Migrations skips migrations that already ran, so this is safe to repeat.
const testEnv = env as unknown as { AUTH_DB: D1Database; TEST_MIGRATIONS: D1Migration[]; DATABASE_URL: string };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);

// Point the Worker at this test run's own Neon database, made and migrated by
// test/global/neon-setup.ts. The tests and the Worker share this env object,
// so the Worker's withDb() connects there too. vitest.config.ts starts
// DATABASE_URL at an address that can't connect, so if this ever stopped
// working the tests would fail loudly rather than reach your dev branch.
testEnv.DATABASE_URL = inject("databaseUrl");
if (testEnv.DATABASE_URL !== inject("databaseUrl")) {
  throw new Error("Couldn't point DATABASE_URL at the test database, so the tests stop here.");
}
