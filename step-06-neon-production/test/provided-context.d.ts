// Values the global setup (test/global/neon-setup.ts) hands to every test file,
// read there with `inject("connectorDatabaseUrl")` and so on.
import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * This test run's own Neon database, as stockroom_connector (no BYPASSRLS).
     * The Worker under test and every row-level security test use this one.
     */
    connectorDatabaseUrl: string;
    /**
     * The same database as its owner, which bypasses row-level security. Only
     * for planting test rows, checking the migrations, and the bypass query check.
     */
    ownerDatabaseUrl: string;
    /** The migration files in db/migrations/, in order, that setup applied. */
    migrationFiles: string[];
  }
}
