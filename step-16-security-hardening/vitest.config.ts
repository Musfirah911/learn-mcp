import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside the real Workers runtime (workerd), configured from
// the same cloudflare.config.ts that `cf dev` and `cf deploy` use.
export default defineConfig(async () => {
  // The HYPERDRIVE binding needs a local connection string, like `npm run dev`.
  // Never your dev branch or the live step-11 branch: this is set (overriding anything in your
  // shell) to an address that can't connect, and test/setup.ts swaps it for
  // this test run's own Neon database, as the connector role.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
    "postgresql://not-set:not-set@hyperdrive-set-by-test-setup.invalid:5432/none";
  // The same for the enterprise database's binding, once cloudflare.config.ts has it.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1 =
    "postgresql://not-set:not-set@hyperdrive-set-by-test-setup.invalid:5432/none";

  // Read the D1 migrations here, in Node, so test/setup.ts can apply them to the
  // test runtime's own empty database before the tests run.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        // The AI binding would otherwise call Workers AI over the network and need
        // a Cloudflare login. Tests use the deterministic embedder instead.
        remoteBindings: false,
        config: true,
        miniflare: {
          // The installed local runtime (workerd 1.20261201.1) supports dates up to 2026-12-15, a day before
          // the Worker's own date in cloudflare.config.ts. Tests only; remove it when the packages are updated.
          compatibilityDate: "2026-12-15",
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values, so the tests never need your .dev.vars. The
            // tests call http://localhost/mcp, so that is the token audience.
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // The key that seals confirmations (32 bytes or more). Test-only, like the one above.
            REQUEST_STATE_SECRET: "test-only-request-state-key-0123456789-abcdefghij",
            BETTER_AUTH_URL: "http://localhost",
            // Selects the deterministic test embedder in src/search/embed.ts.
            EMBEDDINGS: "test",
            // The real limit is 20 a minute. The suite makes many writes as one user, so it runs
            // with a high one; test/rate-limit.test.ts checks the real behaviour with its own value.
            WRITE_RATE_LIMIT: "1000",
            // The same for reads, and for the registration and sign-up caps: the suite signs in and calls
            // far more than any real user. test/security-limits.test.ts checks the real behaviour with its own values.
            READ_RATE_LIMIT: "1000",
            REGISTRATION_CAP_PER_HOUR: "100000",
            SIGNUP_CAP_PER_HOUR: "100000",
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
      // default 5 seconds on a cold start. Each tool call that reaches Neon is
      // also a round trip to the branch's region (about 3 seconds from a far-away
      // network), and some tests make ten calls in a row, so they get 90 seconds.
      testTimeout: 90_000,
      // Making a Neon branch and waking its compute takes a little while.
      hookTimeout: 120_000,
    },
  };
});
