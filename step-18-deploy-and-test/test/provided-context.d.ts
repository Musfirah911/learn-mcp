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
    signInDatabaseUrl: string;
    /**
     * A second database in the same test branch, standing in for an
     * enterprise company's own database, as stockroom_connector. The Worker's
     * HYPERDRIVE_ENTERPRISE_1 binding points here during tests.
     */
    enterpriseConnectorDatabaseUrl: string;
    /** The same enterprise database as its owner, for planting rows. */
    enterpriseOwnerDatabaseUrl: string;
    /** The migration files in db/migrations/, in order, that setup applied. */
    migrationFiles: string[];
    /** Every .ts and .tsx file under widgets/ (not dist), as relative path to source text, for the security tests that scan them. */
    widgetSources: Record<string, string>;
    /** The text of make-hyperdrive.mjs, which creates the Hyperdrive config, so a test can check that query caching is off. */
    hyperdriveScript: string;
  }
}
