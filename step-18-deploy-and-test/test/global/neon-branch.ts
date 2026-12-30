// Runs in Node (Vitest's global setup), not in the Workers runtime.
//
// Makes a throwaway Neon branch for one test run, through the Neon API:
// https://api-docs.neon.tech/reference/getting-started-with-neon-api
// The branch gets a new, empty database, so the migrations run from zero on
// every test run, proving they work on a fresh database.

const API = "https://console.neon.tech/api/v2";

/** The test database's name inside the throwaway branch. */
export const TEST_DATABASE = "stockroom_test";
/** The stand-in for an enterprise company's own database, in the same branch. */
export const TEST_ENTERPRISE_DATABASE = "stockroom_test_enterprise";
/** Staging mode's sign-in database (test/staging-sign-in.test.ts). */
export const TEST_SIGN_IN_DATABASE = "stockroom_test_auth";

export type NeonTestConfig = {
  apiKey: string;
  projectId: string;
  /** The branch to copy: its name (production) or its ID (br-...). */
  parentBranch: string;
};

export type TestBranch = { branchId: string; branchName: string; connectionUri: string };

type Operation = { id: string; status: string };

/** Calls the Neon API, retrying while the branch is busy with another operation. */
export async function neon<T>(config: NeonTestConfig, method: string, path: string, body?: unknown): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    // 423 Locked: an earlier operation on this branch (creating it, starting its
    // compute) hasn't finished. Wait and try again.
    if (response.status === 423 && attempt < 30) {
      await sleep(1_000);
      continue;
    }
    if (!response.ok) {
      throw new Error(`Neon API ${method} ${path} failed with ${response.status}: ${await response.text()}`);
    }
    return (await response.json()) as T;
  }
}

/** Waits until every operation Neon started for us has finished. */
export async function waitFor(config: NeonTestConfig, operations: Operation[]): Promise<void> {
  for (const op of operations) {
    for (let attempt = 1; ; attempt++) {
      const { operation } = await neon<{ operation: Operation }>(
        config,
        "GET",
        `/projects/${config.projectId}/operations/${op.id}`,
      );
      if (operation.status === "finished" || operation.status === "skipped") break;
      if (operation.status === "failed" || operation.status === "error" || attempt > 120) {
        throw new Error(`Neon operation ${op.id} ended as ${operation.status}.`);
      }
      await sleep(1_000);
    }
  }
}

/** Finds the parent branch's ID from its name (or returns the ID if given one). */
async function parentBranchId(config: NeonTestConfig): Promise<string> {
  if (config.parentBranch.startsWith("br-")) return config.parentBranch;
  const { branches } = await neon<{ branches: { id: string; name: string }[] }>(
    config,
    "GET",
    `/projects/${config.projectId}/branches`,
  );
  const parent = branches.find((b) => b.name === config.parentBranch);
  if (!parent) {
    throw new Error(`No Neon branch named "${config.parentBranch}" in project ${config.projectId}. Check NEON_TEST_PARENT_BRANCH in .env.`);
  }
  return parent.id;
}

export async function createTestBranch(config: NeonTestConfig): Promise<TestBranch> {
  const parentId = await parentBranchId(config);
  const branchName = `test-run-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  // If this run crashes before it can delete the branch, Neon deletes it anyway.
  // The safety net must outlast the longest run: the whole suite takes over an
  // hour with --no-file-parallelism, and a branch that expires mid-run fails
  // every later file with "password authentication failed" or "endpoint not found".
  const expiresAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();

  const created = await neon<{ branch: { id: string }; operations: Operation[] }>(
    config,
    "POST",
    `/projects/${config.projectId}/branches`,
    {
      branch: { parent_id: parentId, name: branchName, expires_at: expiresAt },
      endpoints: [{ type: "read_write" }],
    },
  );
  const branchId = created.branch.id;

  try {
    await waitFor(config, created.operations);

    const connectionUri = await createTestDatabase(config, branchId, TEST_DATABASE);
    return { branchId, branchName, connectionUri };
  } catch (error) {
    await deleteTestBranch(config, branchId).catch(() => {});
    throw error;
  }
}

/**
 * Adds an empty database to the test branch and returns its owner connection
 * string. The test run makes two: the shared tier's, and one standing in for
 * an enterprise company's own database.
 */
export async function createTestDatabase(config: NeonTestConfig, branchId: string, name: string): Promise<string> {
  // The new database is owned by the same role that owns the parent's
  // databases (normally neondb_owner), like the migrations' role in production.
  const { databases } = await neon<{ databases: { name: string; owner_name: string }[] }>(
    config,
    "GET",
    `/projects/${config.projectId}/branches/${branchId}/databases`,
  );
  const owner = databases[0]?.owner_name;
  if (!owner) throw new Error(`Branch ${config.parentBranch} has no database, so the test can't tell which role to use.`);

  const db = await neon<{ operations: Operation[] }>(
    config,
    "POST",
    `/projects/${config.projectId}/branches/${branchId}/databases`,
    { database: { name, owner_name: owner } },
  );
  await waitFor(config, db.operations);

  const query = new URLSearchParams({ branch_id: branchId, database_name: name, role_name: owner });
  const { uri } = await neon<{ uri: string }>(config, "GET", `/projects/${config.projectId}/connection_uri?${query}`);
  return uri;
}

export async function deleteTestBranch(config: NeonTestConfig, branchId: string): Promise<void> {
  await neon(config, "DELETE", `/projects/${config.projectId}/branches/${branchId}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
