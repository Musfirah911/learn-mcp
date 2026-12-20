// The tenants catalog: which tier each company is in and where its data lives.
//
//   npm run tenants:list
//   npm run tenants:set -- --org <company ID> --tier shared
//   npm run tenants:set -- --org <company ID> --tier enterprise --db HYPERDRIVE_ENTERPRISE_1
//
// Writes the catalog row to the shared database (NEON_MIGRATE_URL), as its
// owner, and the company's settings row (with the defaults, if it has none)
// to the database its data lives in. The Worker refuses any company with no
// catalog row, so every company needs one before its users can call a tool. Find company IDs with npm run auth:companies:remote.
//
// Changing an existing company's placement does NOT move its data. Moving a
// company between tiers is a planned operation (TENANCY.md section 2), so the
// script refuses unless you add --force after doing that work.

import pg from "pg";
import { ENTERPRISE_BINDINGS, isEnterpriseBinding } from "../src/tenant/databases.ts";
import { SHARED, type TenantDatabase, databaseFromArgs, describeDatabase } from "./tenant-databases.ts";

const argv = process.argv.slice(2);
const command = argv[0];
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

// Always the shared database: that is where the Worker reads the catalog.
// (--db here names the company's binding, not the database to write to.)
const shared = databaseFromArgs([]);
console.log(`Catalog in ${describeDatabase(shared)}`);

const client = new pg.Client({ connectionString: shared.url, connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error(`Database connection error: ${String(error)}`));

try {
  await client.connect();
  if (command === "list") await list();
  else if (command === "set") await set();
  else throw new Error("Usage: tenants.ts list | set --org <id> --tier shared|enterprise [--db <binding>] [--force]");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}

/** Every company's row. Only the owner can see them all (it has BYPASSRLS in Neon). */
async function list(): Promise<void> {
  const { rows } = await client.query<{ org_id: string; tier: string; db_binding: string | null }>(
    `SELECT org_id, tier, db_binding FROM public.tenants ORDER BY tier, org_id`,
  );
  if (rows.length === 0) console.log("No companies in the catalog yet.");
  for (const r of rows) console.log(`  ${r.org_id.padEnd(40)} ${r.tier.padEnd(11)} ${r.db_binding ?? ""}`);
}

async function set(): Promise<void> {
  const orgId = option("org")?.trim();
  const tier = option("tier");
  const binding = option("db") ?? null;
  if (!orgId) throw new Error("Give the company: --org <company ID>.");
  if (tier !== "shared" && tier !== "enterprise") throw new Error("Give the tier: --tier shared or --tier enterprise.");
  if (tier === "shared" && binding !== null) throw new Error("A shared company has no --db.");
  if (tier === "enterprise" && (binding === null || !isEnterpriseBinding(binding))) {
    throw new Error(`An enterprise company needs --db with one of: ${ENTERPRISE_BINDINGS.join(", ")}.`);
  }

  await client.query("BEGIN");
  try {
    // Set the company like every other writer, so the RLS WITH CHECK passes on
    // its own merits rather than because the owner skips it.
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const { rows } = await client.query<{ tier: string; db_binding: string | null }>(
      `SELECT tier, db_binding FROM public.tenants WHERE org_id = $1`,
      [orgId],
    );
    const before = rows[0];
    if (before && (before.tier !== tier || before.db_binding !== binding) && !argv.includes("--force")) {
      throw new Error(
        `${orgId} is already ${before.tier}${before.db_binding ? ` (${before.db_binding})` : ""}. ` +
          "Changing it doesn't move the company's data: move the data first (TENANCY.md section 2), then rerun with --force.",
      );
    }
    await client.query(
      `INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, db_binding = EXCLUDED.db_binding`,
      [orgId, tier, binding],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
  console.log(`${orgId}: ${tier}${binding ? ` in ${binding}` : ` (${SHARED} database)`}.`);

  // The company's settings row (migration 0009), in the database its data
  // lives in. The settings tools refuse a company without one: there is no
  // shared default. Running set again for the same company keeps its values.
  await createSettingsRow(orgId, tier === "enterprise" && binding ? databaseFromArgs(["--db", binding]) : shared);

  if (tier === "enterprise") {
    console.log(`Seed its data into its own database: npm run neon:seed -- --org ${orgId} --db ${binding}`);
  }
}

/** Adds the company's settings row with the defaults, if it has none yet. */
async function createSettingsRow(orgId: string, db: TenantDatabase): Promise<void> {
  const target = db.url === shared.url ? client : new pg.Client({ connectionString: db.url, connectionTimeoutMillis: 15_000 });
  if (target !== client) await target.connect();
  try {
    await target.query("BEGIN");
    await target.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const { rowCount } = await target.query(
      `INSERT INTO public.company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`,
      [orgId],
    );
    await target.query("COMMIT");
    console.log(`Settings in ${describeDatabase(db)}: ${rowCount ? "created with the defaults" : "already there, kept"}.`);
  } catch (error) {
    await target.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    if (target !== client) await target.end().catch(() => {});
  }
}
