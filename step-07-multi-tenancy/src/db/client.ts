import { Client } from "pg";
import { type Identity, requireIdentity } from "../auth/identity";

/**
 * The only file in src/ that imports the database driver, and the only one
 * that opens a transaction or sets the company.
 *
 * Tools call forTenant() and never touch `pg` themselves. forTenant takes the
 * company from the verified token, never from tool input, and sets it for one
 * transaction, which row-level security (migration 0007) then enforces.
 *
 * Why node-postgres (`pg`): it is the driver Cloudflare and Neon recommend
 * behind Hyperdrive. It speaks the normal Postgres protocol over a TCP socket,
 * which Workers support.
 */

/** What forTenant needs from the Worker's env: the Hyperdrive binding. */
export type DbEnv = { HYPERDRIVE: { connectionString: string } };

/** A connected client, as tools see it. Only `query` is needed. */
export type Db = Pick<Client, "query">;

/** The part of a tool handler's context that carries the verified token. */
type ToolContext = Parameters<typeof requireIdentity>[0];

/**
 * Runs `run` in one transaction for the caller's company, then commits.
 *
 * Hyperdrive pools connections in transaction mode: a connection serves one
 * transaction, then goes back to the pool for someone else's request. So the
 * company is set with set_config(..., true), which lasts only until this
 * transaction ends: the next request on the same pooled connection starts
 * with no company, sees nothing, and sets its own (book lesson 19.9). A plain
 * session-level SET would be the bug lesson 19.9 warns about.
 *
 * If `run` throws, the transaction rolls back, so a write never half-succeeds.
 */
export async function forTenant<T>(
  env: DbEnv,
  ctx: ToolContext,
  run: (db: Db, identity: Identity) => Promise<T>,
): Promise<T> {
  const identity = requireIdentity(ctx);
  return withClient(env.HYPERDRIVE.connectionString, async (db) => {
    await db.query("BEGIN");
    try {
      // The company is a parameter, never pasted into the SQL text.
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [identity.orgId]);
      const result = await run(db, identity);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
}

/**
 * Opens a connection, runs `run`, and always closes the connection.
 *
 * One new client per call, never one kept in a module variable: a Worker must
 * not keep anything in memory between requests (book lesson 17.4). Through
 * Hyperdrive this is cheap, because Hyperdrive keeps the real connections to
 * Neon warm and hands this client one of them.
 *
 * Tools must not call this directly: it sets no company, so under row-level
 * security every business table looks empty. Use forTenant().
 */
export async function withClient<T>(connectionString: string, run: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString,
    // Neon may need a moment to wake a branch that scaled to zero, but a tool
    // call shouldn't hang for ever if the database is down.
    connectionTimeoutMillis: 10_000,
  });

  // Set once we start closing; see the 'error' listener below.
  let closing = false;

  // Without a listener, an error on an idle connection (the network dropping)
  // is an unhandled 'error' event that crashes the request. With one, it is
  // logged and the query in progress fails normally. Only the error code is
  // logged: a driver message can quote row values.
  client.on("error", (error) => {
    // While closing, the socket reports "This socket has been closed". The
    // result is already in hand, so it is noise, not a failure.
    if (closing) return;
    console.error(JSON.stringify({ event: "db_error", code: errorCode(error) }));
  });

  await client.connect();
  try {
    return await run(client);
  } finally {
    // Close even when run() throws, so no socket is left open.
    closing = true;
    await client.end().catch((error: unknown) => {
      console.error(JSON.stringify({ event: "db_close_error", code: errorCode(error) }));
    });
  }
}

/** The Postgres error code (SQLSTATE) or Node error code, without the message. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return error instanceof Error ? error.name : "unknown";
}
