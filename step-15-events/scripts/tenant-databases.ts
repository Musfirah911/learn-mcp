// Which Neon databases the owner scripts can reach, as their OWNER role.
//
// One per tenant database, each from the git-ignored .env file:
//   shared                    NEON_MIGRATE_URL
//   HYPERDRIVE_ENTERPRISE_1   NEON_MIGRATE_URL_HYPERDRIVE_ENTERPRISE_1
//   ...one more for each binding in src/tenant/databases.ts
//
// The names are the Worker's Hyperdrive binding names, so it is clear which
// owner string belongs to which binding. The list of bindings comes from the
// same file the Worker uses, so the scripts can't forget a database the
// Worker can route to.

import { ENTERPRISE_BINDINGS, type EnterpriseBinding, isEnterpriseBinding } from "../src/tenant/databases.ts";

export const SHARED = "shared";

export type TenantDatabaseName = typeof SHARED | EnterpriseBinding;

export type TenantDatabase = { name: TenantDatabaseName; envVar: string; url: string };

export function envVarFor(name: TenantDatabaseName): string {
  return name === SHARED ? "NEON_MIGRATE_URL" : `NEON_MIGRATE_URL_${name}`;
}

/**
 * Every tenant database: the shared one first, then each enterprise binding.
 * `missing` lists the .env variables that aren't set, so a caller that must
 * reach every database can refuse to start rather than skip one quietly.
 */
export function allTenantDatabases(): { databases: TenantDatabase[]; missing: string[] } {
  const databases: TenantDatabase[] = [];
  const missing: string[] = [];
  for (const name of [SHARED, ...ENTERPRISE_BINDINGS] as const) {
    const envVar = envVarFor(name);
    const url = process.env[envVar];
    if (url) databases.push({ name, envVar, url });
    else missing.push(envVar);
  }
  return { databases, missing };
}

/**
 * The database named by `--db <name>` on the command line, or the shared one.
 * Exits with a clear message if the name is unknown or its URL isn't set.
 */
export function databaseFromArgs(argv: string[] = process.argv): TenantDatabase {
  const flag = argv.indexOf("--db");
  const name = flag >= 0 ? argv[flag + 1] : SHARED;
  if (name !== SHARED && (name === undefined || !isEnterpriseBinding(name))) {
    console.error(`Unknown --db "${name ?? ""}". Use ${[SHARED, ...ENTERPRISE_BINDINGS].join(" or ")}.`);
    process.exit(1);
  }
  const envVar = envVarFor(name);
  const url = process.env[envVar];
  if (!url) {
    console.error(`${envVar} is not set. Add the ${name} database's owner connection string to .env (see .env.example).`);
    process.exit(1);
  }
  return { name, envVar, url };
}

/** "neondb on ep-...neon.tech", without the password. */
export function describeDatabase(db: TenantDatabase): string {
  const target = new URL(db.url);
  return `${db.name}: ${target.pathname.slice(1)} on ${target.hostname}`;
}
