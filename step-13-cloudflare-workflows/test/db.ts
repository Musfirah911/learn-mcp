import { inject } from "vitest";
import { type Db, withClient } from "../src/db/client";

/**
 * Two ways for a test to reach this run's own Neon database, one per role.
 */

/**
 * As stockroom_connector, the Worker's own least-privilege role, in one
 * transaction with `orgId` set as the company exactly as forTenant() sets it
 * (or no company at all, with null). Use it for every row-level security
 * check: this role has no BYPASSRLS, so the policies really apply. The
 * transaction always rolls back, so a test's writes never stay behind.
 */
export function asConnector<T>(orgId: string | null, run: (db: Db) => Promise<T>): Promise<T> {
  return withClient(inject("connectorDatabaseUrl"), async (db) => {
    await db.query("BEGIN");
    try {
      if (orgId !== null) await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      return await run(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
    }
  });
}

/**
 * As the branch's owner (neondb_owner), which is in neon_superuser and so
 * BYPASSES row-level security. Only for planting test rows for several
 * companies, checking the migrations, and the bypass query check. Never use
 * it to show that one company can't see another's rows: it would pass even
 * with broken policies.
 */
export function withOwnerDb<T>(run: (db: Db) => Promise<T>): Promise<T> {
  return withClient(inject("ownerDatabaseUrl"), run);
}
