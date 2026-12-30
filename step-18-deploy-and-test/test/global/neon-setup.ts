// Vitest global setup: runs once per `npm test`, in Node, before any test file.
//
// The tests use a real Postgres, never a mock, because a mock can't catch a
// wrong SQL statement. So each run:
//   1. makes a throwaway Neon branch (from the empty parent branch of the test project) with an empty database,
//   2. applies db/migrations/ to it with the same runner `npm run neon:migrate` uses,
//   3. gives the least-privilege connector role a password, and hands both
//      connection strings to the tests (test/setup.ts points the Worker's
//      HYPERDRIVE binding at the connector's),
//   4. deletes the branch when the run ends.
//
// With TEST_POSTGRES_URL set (CI), steps 1 and 4 make and drop two databases on a local Postgres instead
// (local-database.ts). Everything between is the same. There is no third choice: with no database the run
// fails, it never skips a test.

import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { applyMigrations, readMigrations } from "../../db/migrate.ts";
import {
  type NeonTestConfig,
  TEST_ENTERPRISE_DATABASE,
  TEST_SIGN_IN_DATABASE,
  createTestBranch,
  createTestDatabase,
  deleteTestBranch,
} from "./neon-branch.ts";
import { grantSignInDatabase, lockBusinessDatabase } from "../../db/staging-roles.ts";
import { type LocalDatabases, createLocalDatabases } from "./local-database.ts";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const root = project.config.root;
  // Source files the security tests read as text (the Workers runtime can't read files). Read first, so a missing
  // file fails the run before a Neon branch is made.
  const widgetSources = readSources(join(root, "widgets"));
  const hyperdriveScript = readFileSync(join(root, "make-hyperdrive.mjs"), "utf8");

  const database = await makeDatabases(root);

  const migrationsDir = join(root, "db", "migrations");
  let connectorUrl: string;
  let signInUrl: string;
  try {
    // The shared tier's database, then a second one that stands in for an
    // enterprise company's own database. Both get the same migrations,
    // exactly as `npm run neon:migrate:all` does.
    await migrate(database.ownerUrl, migrationsDir);
    await migrate(database.enterpriseOwnerUrl, migrationsDir);
    connectorUrl = await connectorConnectionString(database.ownerUrl);
    signInUrl = await signInConnectionString(database, connectorUrl, readFileSync(join(root, "db", "auth", "0001_sign_in.sql"), "utf8"));
  } catch (error) {
    await database.remove().catch(() => {});
    throw error;
  }

  // Two roles, two strings. The Worker under test, and every row-level
  // security test, use the connector: the owner (neondb_owner) is in
  // neon_superuser and has BYPASSRLS, so a test run as the owner would pass
  // even with broken policies. The owner string is only for planting test
  // rows, checking the migrations, and the bypass query check.
  project.provide("connectorDatabaseUrl", connectorUrl);
  project.provide("ownerDatabaseUrl", database.ownerUrl);
  project.provide("signInDatabaseUrl", signInUrl);
  // Roles belong to the branch, so the connector's password works in both
  // databases; only the database name in the string differs.
  project.provide("enterpriseConnectorDatabaseUrl", withDatabase(connectorUrl, TEST_ENTERPRISE_DATABASE));
  project.provide("enterpriseOwnerDatabaseUrl", database.enterpriseOwnerUrl);
  // The Workers runtime can't read the files itself, so pass their names on.
  project.provide("migrationFiles", (await readMigrations(migrationsDir)).map((m) => m.file));
  project.provide("widgetSources", widgetSources);
  project.provide("hyperdriveScript", hyperdriveScript);

  // Vitest calls this when the run ends, whether the tests passed or failed.
  return () => database.remove();
}

/** This run's two empty databases, as their owner, and how to remove them afterwards. */
async function makeDatabases(root: string): Promise<LocalDatabases> {
  const localUrl = process.env.TEST_POSTGRES_URL;
  if (localUrl) {
    console.log("Test database: local Postgres (TEST_POSTGRES_URL)");
    return createLocalDatabases(localUrl);
  }
  // CI holds no Neon key on purpose, so a missing local database is a broken job, not a reason to look elsewhere.
  if (process.env.CI) throw new Error("In CI the tests need TEST_POSTGRES_URL, a Postgres started by the job. It isn't set.");

  const config = readConfig(join(root, ".env"));
  const branch = await createTestBranch(config);
  console.log(`Test database: Neon branch ${branch.branchName}`);
  const remove = async () => {
    await deleteTestBranch(config, branch.branchId);
    console.log(`Deleted Neon branch ${branch.branchName}`);
  };
  try {
    const enterpriseOwnerUrl = await createTestDatabase(config, branch.branchId, TEST_ENTERPRISE_DATABASE);
    const signInOwnerUrl = await createTestDatabase(config, branch.branchId, TEST_SIGN_IN_DATABASE);
    return { ownerUrl: branch.connectionUri, enterpriseOwnerUrl, signInOwnerUrl, remove };
  } catch (error) {
    await remove().catch(() => {});
    throw error;
  }
}

/** Every .ts and .tsx file under the widgets folder (not the built dist), as relative path to text. */
function readSources(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const parts = name.split(/[\\/]/);
    if (parts.includes("dist") || parts.includes("node_modules") || !/\.tsx?$/.test(name)) continue;
    found[parts.join("/")] = readFileSync(join(dir, name), "utf8");
  }
  return found;
}

function readConfig(envFile: string): NeonTestConfig {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // Missing file: the check below names what to add.
  }
  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  const parentBranch = process.env.NEON_TEST_PARENT_BRANCH ?? "production";
  if (!apiKey || !projectId) {
    throw new Error(
      "The tests need a real Postgres: set NEON_API_KEY and NEON_PROJECT_ID in .env (see .env.example), so each test run can make its own Neon branch.",
    );
  }
  return { apiKey, projectId, parentBranch };
}

/**
 * Gives this throwaway branch's stockroom_connector (made by migration 0006,
 * or inherited from the parent branch) a random password, and returns its
 * connection string. Only this branch changes: Neon keeps a role's password
 * per branch, and the branch is deleted at the end of the run.
 */
async function connectorConnectionString(ownerUrl: string): Promise<string> {
  const client = new pg.Client({ connectionString: ownerUrl, connectionTimeoutMillis: 15_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    const password = randomBytes(32).toString("base64url");
    await client.query(`ALTER ROLE stockroom_connector WITH PASSWORD ${client.escapeLiteral(password)}`);
    const url = new URL(ownerUrl);
    url.username = "stockroom_connector";
    url.password = password;
    return url.toString();
  } finally {
    await client.end().catch(() => {});
  }
}

/** Staging's sign-in database and rights, made the way scripts/setup-staging.ts makes them. */
async function signInConnectionString(database: LocalDatabases, connectorUrl: string, schema: string): Promise<string> {
  const password = randomBytes(32).toString("base64url");
  const owner = async (url: string, work: (client: pg.Client) => Promise<unknown>) => {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
    client.on("error", () => {});
    await client.connect();
    try {
      await work(client);
    } finally {
      await client.end().catch(() => {});
    }
  };
  for (const url of [database.ownerUrl, database.enterpriseOwnerUrl]) {
    await owner(url, (db) => lockBusinessDatabase(db, new URL(url).pathname.slice(1), new URL(connectorUrl).password));
  }
  await owner(database.signInOwnerUrl, async (db) => {
    await db.query(schema);
    await grantSignInDatabase(db, TEST_SIGN_IN_DATABASE, password);
  });
  const url = new URL(database.signInOwnerUrl);
  url.username = "stockroom_auth";
  url.password = password;
  return url.toString();
}

/** The same connection string, for another database on the same server. */
function withDatabase(connectionString: string, database: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${database}`;
  return url.toString();
}

/** Connects, retrying while the new branch's compute starts, then migrates. */
async function migrate(connectionString: string, dir: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
    client.on("error", () => {}); // a dropped socket fails the query below instead
    try {
      await client.connect();
    } catch (error) {
      await client.end().catch(() => {});
      if (attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      continue;
    }
    try {
      await applyMigrations(client, dir, (line) => console.log(`  ${line}`));
      return;
    } finally {
      await client.end().catch(() => {});
    }
  }
}
