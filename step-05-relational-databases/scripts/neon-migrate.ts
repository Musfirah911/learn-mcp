// Applies the Neon migrations in db/migrations/, or shows their status.
//
//   npm run neon:migrate   apply every pending migration, in order
//   npm run neon:status    list applied and pending migrations, change nothing
//
// It connects with NEON_MIGRATE_URL from the git-ignored .env file (see
// .env.example). Point it at your dev branch while you experiment, and at the
// step-05 branch when the design is final. Node 26 runs this .ts file directly.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// pg is a CommonJS package, so Node needs the default import here.
import pg from "pg";
import { applyMigrations, migrationStatus } from "../db/migrate.ts";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

const url = process.env.NEON_MIGRATE_URL;
if (!url) {
  console.error("NEON_MIGRATE_URL is not set. Copy .env.example to .env and paste your Neon branch's connection string.");
  process.exit(1);
}

// Say which database we are about to change, without printing the password.
const target = new URL(url);
console.log(`Neon database: ${target.pathname.slice(1)} on ${target.hostname}`);

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error(`Database connection error: ${String(error)}`));

try {
  await client.connect();
  if (process.argv.includes("--status")) {
    const { applied, pending } = await migrationStatus(client, MIGRATIONS_DIR);
    console.log(`Applied (${applied.length}):`);
    for (const m of applied) console.log(`  ${m.version}_${m.name}  ${m.appliedAt.toISOString()}`);
    console.log(`Pending (${pending.length}):`);
    for (const m of pending) console.log(`  ${m.file}`);
  } else {
    await applyMigrations(client, MIGRATIONS_DIR);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
