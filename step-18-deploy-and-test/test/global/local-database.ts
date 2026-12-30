// Runs in Node (Vitest's global setup), not in the Workers runtime.
//
// The same two empty databases neon-branch.ts makes, on a Postgres running on this machine instead: what CI
// uses, so it needs no Neon key. test/global/local-roles.sql must have run first: it makes the roles Neon
// has, so row-level security is tested the same way.

import pg from "pg";
import { TEST_DATABASE, TEST_ENTERPRISE_DATABASE, TEST_SIGN_IN_DATABASE } from "./neon-branch.ts";

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];

export type LocalDatabases = { ownerUrl: string; enterpriseOwnerUrl: string; signInOwnerUrl: string; remove: () => Promise<void> };

/** `url` is neondb_owner's connection string to any database on the server, such as postgres. */
export async function createLocalDatabases(url: string): Promise<LocalDatabases> {
  // This drops and recreates databases, so it never goes anywhere but this machine.
  if (!LOCAL_HOSTS.includes(new URL(url).hostname)) {
    throw new Error("TEST_POSTGRES_URL must be a Postgres on localhost: the tests drop and recreate databases there.");
  }
  const admin = async (run: (client: pg.Client) => Promise<void>) => {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
    await client.connect();
    try {
      await run(client);
    } finally {
      await client.end().catch(() => {});
    }
  };
  const names = [TEST_DATABASE, TEST_ENTERPRISE_DATABASE, TEST_SIGN_IN_DATABASE];
  const drop = (client: pg.Client, name: string) => client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);

  await admin(async (client) => {
    // Like Neon's owner: not a superuser, but it bypasses row-level security. A superuser here would make
    // the isolation tests prove less than they do on Neon, so stop instead.
    const { rows } = await client.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    if (rows[0]?.rolsuper !== false || rows[0]?.rolbypassrls !== true) {
      throw new Error("TEST_POSTGRES_URL must sign in as the owner role from test/global/local-roles.sql, not as a superuser.");
    }
    for (const name of names) {
      await drop(client, name);
      await client.query(`CREATE DATABASE ${name}`);
    }
  });

  const to = (database: string) => {
    const next = new URL(url);
    next.pathname = `/${database}`;
    return next.toString();
  };
  return {
    ownerUrl: to(TEST_DATABASE),
    enterpriseOwnerUrl: to(TEST_ENTERPRISE_DATABASE),
    signInOwnerUrl: to(TEST_SIGN_IN_DATABASE),
    remove: () =>
      admin(async (client) => {
        for (const name of names) await drop(client, name);
      }),
  };
}
