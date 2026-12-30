import type { ClientBase } from "pg";

/**
 * The staging roles' rights, used by scripts/setup-staging.ts and by the test
 * setup. Run as the owner. Safe to run again. Roles are made in SQL so they
 * never join neon_superuser and never get BYPASSRLS.
 */
type Owner = Pick<ClientBase, "query" | "escapeLiteral">;

export const AUTH_ROLE = "stockroom_auth";

async function setPassword(db: Owner, role: string, password: string): Promise<void> {
  // A role that already exists must still be a weak one before it gets a password.
  const { rows } = await db.query(
    `SELECT rolsuper OR rolbypassrls OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS strong
       FROM pg_roles r WHERE rolname = $1`,
    [role],
  );
  if (rows[0]?.strong !== false) throw new Error(`The role ${role} is missing, or has more rights than it should. Nothing more was changed.`);
  await db.query(`ALTER ROLE ${role} WITH LOGIN PASSWORD ${db.escapeLiteral(password)}`);
}

/**
 * On a business database, after its migrations: only roles granted CONNECT (the
 * connector, by migration 0006) may connect, not the sign-in role.
 */
export async function lockBusinessDatabase(db: Owner, database: string, connectorPassword: string): Promise<void> {
  await db.query(`REVOKE CONNECT, TEMPORARY ON DATABASE "${database}" FROM PUBLIC`);
  await db.query(`GRANT CONNECT ON DATABASE "${database}" TO stockroom_connector`);
  await setPassword(db, "stockroom_connector", connectorPassword);
}

/** On the sign-in database, after db/auth/0001_sign_in.sql: only the sign-in role may connect. */
export async function grantSignInDatabase(db: Owner, database: string, password: string): Promise<void> {
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${AUTH_ROLE}') THEN
      CREATE ROLE ${AUTH_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
    END IF;
  END $$`);
  await setPassword(db, AUTH_ROLE, password);
  await db.query(`REVOKE CONNECT, TEMPORARY ON DATABASE "${database}" FROM PUBLIC`);
  await db.query(`GRANT CONNECT ON DATABASE "${database}" TO ${AUTH_ROLE}`);
  await db.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
  await db.query(`GRANT USAGE ON SCHEMA public TO ${AUTH_ROLE}`);
  await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${AUTH_ROLE}`);
}
