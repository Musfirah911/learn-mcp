import { describe, expect, it } from "vitest";
import { inject } from "vitest";
import { withTestDb } from "./db";

// These run inside the Workers runtime against this run's own Neon database,
// so they test the real driver, the real connection and real SQL.

describe("the Neon test database", () => {
  it("is this run's own database, reached from the Worker runtime with pg", async () => {
    const { rows } = await withTestDb((db) =>
      db.query<{ database: string; one: number }>(`SELECT current_database() AS database, 1 AS one`),
    );
    // stockroom_test exists only on the throwaway branch, never on dev or step-05.
    expect(rows).toEqual([{ database: "stockroom_test", one: 1 }]);
  });

  it("has every migration in db/migrations/ applied, in order", async () => {
    const { rows } = await withTestDb((db) =>
      db.query<{ file: string }>(`SELECT version || '_' || name || '.sql' AS file FROM public.schema_migrations ORDER BY version`),
    );
    expect(rows.map((r) => r.file)).toEqual(inject("migrationFiles"));
  });

  it("rejects wrong SQL, which a mock would have accepted", async () => {
    await expect(withTestDb((db) => db.query(`SELECT * FROM no_such_table`))).rejects.toMatchObject({
      code: "42P01", // Postgres: undefined_table
    });
  });
});
