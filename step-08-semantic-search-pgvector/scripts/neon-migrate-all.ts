// Applies the same numbered migrations to every tenant database, or shows
// where each one is.
//
//   npm run neon:migrate:all   apply every pending migration, database by database
//   npm run neon:status:all    show each database's version, change nothing
//
// Every tenant database runs exactly the same files in db/migrations/, so a
// tool's SQL works whichever database the tenant router picks (TENANCY.md
// section 2). The list of databases is the shared one plus one per binding in
// src/tenant/databases.ts, each with an owner string in .env (see
// scripts/tenant-databases.ts). If any is missing, nothing runs: a run that
// skipped a database would leave companies on different schemas.
//
// Order of work:
//   1. Check every database first (reachable, no edited or missing migration
//      file). If any check fails, nothing is changed anywhere.
//   2. Apply, shared database first, then each dedicated one. Stop at the
//      first failure: each migration is its own transaction, so the failing
//      file is rolled back, and the summary shows which database is at which
//      version. Fix it and run again; finished databases are skipped.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { type MigrationStatus, applyMigrations, migrationStatus, readMigrations } from "../db/migrate.ts";
import { isEnterpriseBinding } from "../src/tenant/databases.ts";
import { SHARED, type TenantDatabase, allTenantDatabases, describeDatabase } from "./tenant-databases.ts";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const statusOnly = process.argv.includes("--status");

const { databases, missing } = allTenantDatabases();
if (missing.length > 0) {
  console.error(`These tenant databases have no owner connection string in .env: ${missing.join(", ")}.`);
  console.error("Every tenant database must be migrated together, so nothing was changed. Add them (see .env.example).");
  process.exit(1);
}

const latest = (await readMigrations(MIGRATIONS_DIR)).at(-1)?.version ?? "none";
console.log(`Migrations in db/migrations/: up to ${latest}. Tenant databases: ${databases.length}.\n`);

type Row = { db: TenantDatabase; version: string; pending: number; note: string };
const rows: Row[] = [];

/** Runs `work` with an owner connection to one database, always closing it. */
async function withOwner<T>(db: TenantDatabase, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: db.url, connectionTimeoutMillis: 15_000 });
  client.on("error", (error) => console.error(`  ${db.name}: connection error: ${String(error)}`));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

const versionOf = (status: MigrationStatus) => status.applied.at(-1)?.version ?? "none";

// 1. Check every database before touching any.
for (const db of databases) {
  try {
    const status = await withOwner(db, (client) => migrationStatus(client, MIGRATIONS_DIR));
    rows.push({ db, version: versionOf(status), pending: status.pending.length, note: "" });
  } catch (error) {
    rows.push({ db, version: "?", pending: 0, note: `check failed: ${message(error)}` });
  }
}
const failedCheck = rows.some((r) => r.note !== "");

// 2. Apply, unless asked only for status or a check failed.
if (!statusOnly && !failedCheck) {
  for (const row of rows) {
    if (row.pending === 0) {
      row.note = "already up to date";
      continue;
    }
    console.log(`== ${describeDatabase(row.db)}`);
    try {
      const status = await withOwner(row.db, async (client) => {
        await applyMigrations(client, MIGRATIONS_DIR, (line) => console.log(`  ${line}`));
        return migrationStatus(client, MIGRATIONS_DIR);
      });
      row.note = `applied ${row.pending}`;
      row.version = versionOf(status);
      row.pending = status.pending.length;
    } catch (error) {
      row.note = `FAILED: ${message(error)}`;
      // Read where it stopped (earlier files in this run are committed).
      const after = await withOwner(row.db, (client) => migrationStatus(client, MIGRATIONS_DIR)).catch(() => null);
      if (after) {
        row.version = versionOf(after);
        row.pending = after.pending.length;
      }
      process.exitCode = 1;
      break; // stop at the first failure; later databases are left as they were
    }
  }
}

// 3. Cross-check the catalog: every binding a company is routed to must be one
// the Worker knows. Read as the shared database's owner, the only role that may
// see every company's row (Neon's owner role has BYPASSRLS).
const shared = databases.find((d) => d.name === SHARED);
if (shared) {
  try {
    const bindings = await withOwner(shared, async (client) => {
      const { rows: exists } = await client.query<{ ok: boolean }>(`SELECT to_regclass('public.tenants') IS NOT NULL AS ok`);
      if (!exists[0]?.ok) return [];
      const { rows: found } = await client.query<{ db_binding: string; companies: number }>(
        `SELECT db_binding, count(*)::int AS companies FROM public.tenants WHERE db_binding IS NOT NULL GROUP BY db_binding ORDER BY 1`,
      );
      return found;
    });
    for (const { db_binding, companies } of bindings) {
      if (!isEnterpriseBinding(db_binding)) {
        console.error(`Catalog: ${companies} company(ies) point at ${db_binding}, which src/tenant/databases.ts doesn't list.`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(`Couldn't read the tenants catalog: ${message(error)}`);
  }
}

console.log(`\n${statusOnly ? "Status" : "Result"} (latest file: ${latest}):`);
for (const row of rows) {
  console.log(`  ${describeDatabase(row.db).padEnd(70)} at ${row.version}, ${row.pending} pending  ${row.note}`);
}
if (failedCheck) {
  console.error("\nA check failed, so no database was changed.");
  process.exitCode = 1;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
