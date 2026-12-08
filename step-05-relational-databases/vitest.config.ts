import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), configured from
// the same wrangler.jsonc that `wrangler dev` and `wrangler deploy` use.
export default defineConfig(async () => {
  // Read the D1 migrations here, in Node, so test/setup.ts can apply them to the
  // test runtime's own empty database before the tests run.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, so the tests never need your .dev.vars. The
            // tests call http://localhost/mcp, so that is the token audience.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost",
            // Never your dev or step-05 branch. test/setup.ts replaces this with
            // the test run's own Neon database; .invalid can never connect.
            DATABASE_URL: "postgresql://not-set@database-url-set-by-test-setup.invalid/none",
          },
        },
      }),
    ],
    test: {
      // Once per run, in Node: makes a Neon branch for this run, migrates it,
      // and deletes it at the end (test/global/neon-setup.ts).
      globalSetup: ["./test/global/neon-setup.ts"],
      setupFiles: ["./test/setup.ts"],
      // The first request in each test file starts a fresh Workers runtime and
      // loads the whole bundle, Better Auth included, which can take over the
      // default 5 seconds on a cold start. Later requests take milliseconds.
      testTimeout: 30_000,
      // Making a Neon branch and waking its compute takes a little while.
      hookTimeout: 120_000,
    },
  };
});
