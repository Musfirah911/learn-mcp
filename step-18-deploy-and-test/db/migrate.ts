import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ClientBase } from "pg";

/**
 * A small migration runner for the Neon (business) database.
 *
 * Runs in Node, not in the Worker: `npm run neon:migrate` calls it through
 * scripts/neon-migrate.ts, and the test setup calls it to build each test
 * run's fresh database, so tests always get exactly the schema production gets.
 *
 * The rules it enforces (book lesson 19.6):
 *   - Migrations are numbered SQL files in db/migrations/: 0001_name.sql,
 *     0002_name.sql, ... with no gaps and no repeated numbers.
 *   - Each one runs once, in order, and is recorded in schema_migrations.
 *   - Each one runs in its own transaction with its record, so a failing file
 *     changes nothing and is not recorded: fix it and run again.
 *   - A file that already ran must never change. If it has, the runner stops:
 *     add a new migration instead. There are no "down" steps; a mistake is
 *     fixed going forward with another migration.
 *
 * A migration file must not contain its own BEGIN or COMMIT, because the
 * runner wraps it in a transaction. (The few statements Postgres can't run in
 * a transaction, such as CREATE INDEX CONCURRENTLY, don't belong in these
 * migrations.)
 */

export type MigrationFile = {
  version: string; // "0001"
  name: string; // "staging_flat_sales"
  file: string; // "0001_staging_flat_sales.sql"
  sql: string;
  checksum: string;
};

export type AppliedMigration = { version: string; name: string; checksum: string; appliedAt: Date };

export type MigrationStatus = { applied: AppliedMigration[]; pending: MigrationFile[] };

/** Only the client calls the runner needs, so a Pool or a Client both work. */
type Queryable = Pick<ClientBase, "query">;

const FILE_PATTERN = /^(\d{4})_([a-z0-9_]+)\.sql$/;

// Any fixed number works. Every run of this runner, on any machine, asks
// Postgres for the lock with this number, so two runs on one database
// (two terminals, or a test run and a manual run) wait for each other.
const LOCK_KEY = 5_052_026;

/** Reads and checks the migration files, in order. */
export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const migrations: MigrationFile[] = [];

  for (const file of files) {
    const match = FILE_PATTERN.exec(file);
    if (!match) {
      throw new Error(
        `${file} isn't named like a migration. Use four digits, an underscore and a lower-case name, such as 0002_first_normal_form.sql.`,
      );
    }
    const [, version = "", name = ""] = match;
    // Git on Windows may check files out with CRLF line endings. Hash with LF
    // so the same file has the same checksum on every machine.
    const sql = (await readFile(join(dir, file), "utf8")).replace(/\r\n/g, "\n");
    migrations.push({ version, name, file, sql, checksum: sha256(sql) });
  }

  // Numbers must run 0001, 0002, 0003, ... so the order is never in doubt.
  migrations.forEach((m, i) => {
    const expected = String(i + 1).padStart(4, "0");
    if (m.version !== expected) {
      throw new Error(`Expected migration ${expected} but found ${m.file}. Migration numbers must have no gaps or repeats.`);
    }
  });

  return migrations;
}

/** What has run and what will run, without changing anything. */
export async function migrationStatus(db: Queryable, dir: string): Promise<MigrationStatus> {
  const files = await readMigrations(dir);
  const { rows } = await db.query<{ exists: boolean }>(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists`,
  );
  const applied = rows[0]?.exists ? await readApplied(db) : [];
  checkApplied(files, applied);
  const done = new Set(applied.map((a) => a.version));
  return { applied, pending: files.filter((f) => !done.has(f.version)) };
}

/**
 * Applies every pending migration, in order. Returns the files it applied
 * (an empty list when the database was already up to date).
 */
export async function applyMigrations(
  db: Queryable,
  dir: string,
  log: (line: string) => void = console.log,
): Promise<string[]> {
  const files = await readMigrations(dir);

  await db.query(`SELECT pg_advisory_lock($1)`, [LOCK_KEY]);
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version    text PRIMARY KEY,
        name       text NOT NULL,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    // Read what has run only once we hold the lock, so no other run can be
    // halfway through applying the same file.
    const applied = await readApplied(db);
    checkApplied(files, applied);
    const done = new Set(applied.map((a) => a.version));

    const ran: string[] = [];
    for (const migration of files) {
      if (done.has(migration.version)) continue;

      log(`Applying ${migration.file} ...`);
      await db.query("BEGIN");
      try {
        await db.query(migration.sql);
        await db.query(`INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)`, [
          migration.version,
          migration.name,
          migration.checksum,
        ]);
        await db.query("COMMIT");
      } catch (error) {
        await db.query("ROLLBACK");
        throw new Error(`${migration.file} failed and was rolled back, so nothing in it was applied: ${String(error)}`);
      }
      ran.push(migration.file);
    }

    log(ran.length > 0 ? `Applied ${ran.length} migration(s).` : "Already up to date: nothing to apply.");
    return ran;
  } finally {
    await db.query(`SELECT pg_advisory_unlock($1)`, [LOCK_KEY]);
  }
}

async function readApplied(db: Queryable): Promise<AppliedMigration[]> {
  const { rows } = await db.query<{ version: string; name: string; checksum: string; applied_at: Date }>(
    `SELECT version, name, checksum, applied_at FROM public.schema_migrations ORDER BY version`,
  );
  return rows.map((r) => ({ version: r.version, name: r.name, checksum: r.checksum, appliedAt: r.applied_at }));
}

/** Stops if a file that already ran was edited or deleted. */
function checkApplied(files: MigrationFile[], applied: AppliedMigration[]): void {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const done of applied) {
    const file = byVersion.get(done.version);
    if (!file) {
      throw new Error(
        `Migration ${done.version}_${done.name} ran on this database but its file is missing. Restore the file; never delete a migration that ran.`,
      );
    }
    if (file.checksum !== done.checksum) {
      throw new Error(
        `${file.file} was edited after it ran on this database. Put the file back as it was, and make the change in a new migration instead.`,
      );
    }
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
