import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { inject } from "vitest";
import { withClient } from "../src/db/client";
import { asConnector, withOwnerDb } from "./db";

// These run inside the Workers runtime against this run's own Neon database,
// so they test the real driver, the real connection and real SQL.

describe("the Neon test database", () => {
  it("is this run's own database, reached from the Worker runtime with pg", async () => {
    const { rows } = await asConnector(null, (db) =>
      db.query<{ database: string; one: number }>(`SELECT current_database() AS database, 1 AS one`),
    );
    // stockroom_test exists only on the throwaway branch, never on dev or step-06.
    expect(rows).toEqual([{ database: "stockroom_test", one: 1 }]);
  });

  it("is what the Worker's HYPERDRIVE binding reaches, as the connector role, not the owner", async () => {
    const hyperdrive = (env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE;
    const { rows } = await withClient(hyperdrive.connectionString, (db) =>
      db.query<{ who: string; database: string }>(`SELECT current_user AS who, current_database() AS database`),
    );
    expect(rows).toEqual([{ who: "stockroom_connector", database: "stockroom_test" }]);
  });

  it("has every migration in db/migrations/ applied, in order", async () => {
    // schema_migrations is migration bookkeeping, readable only by the owner.
    const { rows } = await withOwnerDb((db) =>
      db.query<{ file: string }>(`SELECT version || '_' || name || '.sql' AS file FROM public.schema_migrations ORDER BY version`),
    );
    expect(rows.map((r) => r.file)).toEqual(inject("migrationFiles"));
  });

  it("rejects wrong SQL, which a mock would have accepted", async () => {
    await expect(asConnector(null, (db) => db.query(`SELECT * FROM no_such_table`))).rejects.toMatchObject({
      code: "42P01", // Postgres: undefined_table
    });
  });
});
