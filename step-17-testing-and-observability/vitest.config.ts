import { defineConfig } from "vitest/config";
import { workersPlugin } from "./vitest.shared.ts";

// The full suite, inside the real Workers runtime, against a real Postgres. See vitest.fast.config.ts for
// the small set that needs no database.
export default defineConfig(async () => {
  return {
    plugins: [await workersPlugin()],
    test: {
      // Once per run, in Node: makes this run's database (a throwaway Neon branch, or the local Postgres
      // that CI starts), migrates it, and removes what it made (test/global/neon-setup.ts).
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
