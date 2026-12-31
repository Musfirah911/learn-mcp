import { defineConfig } from "vitest/config";
import { workersPlugin } from "./vitest.shared.ts";

// `npm run test:fast`, for every change: the tests that need no Postgres. No Neon branch is made and no
// .env is read. The HYPERDRIVE bindings stay pointed at an address that can't connect, so a file added
// here that does reach for the database fails loudly. The full suite is `npm test`.
export default defineConfig(async () => {
  return {
    plugins: [await workersPlugin()],
    test: {
      include: [
        "test/approval.test.ts",
        "test/cimd-fetch.test.ts",
        "test/config.test.ts",
        "test/cross-tenant-retry.test.ts",
        "test/page-busy.test.ts",
        "test/eval-cases.test.ts",
        "test/events-webhook.test.ts",
      "test/invite-signup.test.ts",
      "test/observability.test.ts",
        "test/search/embed.test.ts",
        "test/search/split.test.ts",
        "test/security-caps.test.ts",
        "test/tool-definitions.test.ts",
        "test/task-mapping.test.ts",
        "test/tenancy/helpers.test.ts",
        "test/tenancy/tool-coverage.test.ts",
        "test/user-state.test.ts",
        "test/widget-errors.test.ts",
      ],
      setupFiles: ["./test/setup-d1.ts"],
      testTimeout: 30_000,
    },
  };
});
