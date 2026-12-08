// Vitest global setup: runs once per `npm test`, in Node, before any test file.
//
// The tests use a real Postgres, never a mock, because a mock can't catch a
// wrong SQL statement. So each run:
//   1. makes a throwaway Neon branch (from step-05) with an empty database,
//   2. applies db/migrations/ to it with the same runner `npm run neon:migrate` uses,
//   3. hands its connection string to the tests (test/setup.ts puts it in env),
//   4. deletes the branch when the run ends.

import { join } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { applyMigrations, readMigrations } from "../../db/migrate.ts";
import { type NeonTestConfig, createTestBranch, deleteTestBranch } from "./neon-branch.ts";

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const root = project.config.root;
  const config = readConfig(join(root, ".env"));

  const branch = await createTestBranch(config);
  console.log(`Test database: Neon branch ${branch.branchName}`);

  const migrationsDir = join(root, "db", "migrations");
  try {
    await migrate(branch.connectionUri, migrationsDir);
  } catch (error) {
    await deleteTestBranch(config, branch.branchId).catch(() => {});
    throw error;
  }

  project.provide("databaseUrl", branch.connectionUri);
  // The Workers runtime can't read the files itself, so pass their names on.
  project.provide("migrationFiles", (await readMigrations(migrationsDir)).map((m) => m.file));

  // Vitest calls this when the run ends, whether the tests passed or failed.
  return async () => {
    await deleteTestBranch(config, branch.branchId);
    console.log(`Deleted Neon branch ${branch.branchName}`);
  };
}

function readConfig(envFile: string): NeonTestConfig {
  try {
    process.loadEnvFile(envFile);
  } catch {
    // Missing file: the check below names what to add.
  }
  const apiKey = process.env.NEON_API_KEY;
  const projectId = process.env.NEON_PROJECT_ID;
  const parentBranch = process.env.NEON_TEST_PARENT_BRANCH ?? "step-05";
  if (!apiKey || !projectId) {
    throw new Error(
      "The tests need a real Postgres: set NEON_API_KEY and NEON_PROJECT_ID in .env (see .env.example), so each test run can make its own Neon branch.",
    );
  }
  return { apiKey, projectId, parentBranch };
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
