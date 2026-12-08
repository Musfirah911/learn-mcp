// Values the global setup (test/global/neon-setup.ts) hands to every test file,
// read there with `inject("databaseUrl")`.
import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** Connection string of this test run's own Neon database. */
    databaseUrl: string;
    /** The migration files in db/migrations/, in order, that setup applied. */
    migrationFiles: string[];
  }
}
