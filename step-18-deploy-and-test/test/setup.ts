import { env } from "cloudflare:workers";
import { inject } from "vitest";
import "./setup-d1";

const testEnv = env as unknown as {
  HYPERDRIVE: { connectionString: string };
  HYPERDRIVE_ENTERPRISE_1?: { connectionString: string };
};

// Point the Worker's HYPERDRIVE binding at this test run's own Neon database,
// as stockroom_connector, the same least-privilege role the deployed Worker
// uses. The tests and the Worker share this env object, so every tool call in
// every test runs as the connector, under row-level security. vitest.config.ts
// starts the binding at an address that can't connect, so if this swap ever
// stopped working the tests would fail loudly rather than reach a real branch.
const connectorUrl = inject("connectorDatabaseUrl");
testEnv.HYPERDRIVE = { connectionString: connectorUrl };
if (testEnv.HYPERDRIVE.connectionString !== connectorUrl) {
  throw new Error("Couldn't point the HYPERDRIVE binding at the test database, so the tests stop here.");
}

// The enterprise binding points at the test run's second database, as the
// same connector role, so the tenant router can be tested end to end.
const enterpriseUrl = inject("enterpriseConnectorDatabaseUrl");
testEnv.HYPERDRIVE_ENTERPRISE_1 = { connectionString: enterpriseUrl };
if (testEnv.HYPERDRIVE_ENTERPRISE_1.connectionString !== enterpriseUrl) {
  throw new Error("Couldn't point the HYPERDRIVE_ENTERPRISE_1 binding at the test database, so the tests stop here.");
}
