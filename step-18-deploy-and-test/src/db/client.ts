import { Client, Pool } from "pg";
import type { TenantContext } from "../tenant/context";
import { type RouterEnv, connectionStringFor } from "../tenant/router";
import { withSpan, safeConsole } from "../observability";

/**
 * The only file in src/ that imports the database driver, and the only one
 * that opens a transaction or sets the company.
 *
 * Tools call forTenant() and never touch `pg` themselves. forTenant takes the
 * company from the tenant context the guard resolved from the verified token
 * (a branded type, so a tool can't make one up), never from tool input, and
 * sets it for one transaction, which row-level security (migration 0007) then
 * enforces.
 *
 * Why node-postgres (`pg`): it is the driver Cloudflare and Neon recommend
 * behind Hyperdrive. It speaks the normal Postgres protocol over a TCP socket,
 * which Workers support.
 */

/**
 * What forTenant needs from the Worker's env: the shared HYPERDRIVE binding
 * and any enterprise bindings. The tenant router picks one.
 */
export type DbEnv = RouterEnv;

/** A connected client, as tools see it. Only `query` is needed. */
export type Db = Pick<Client, "query">;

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
 *
 * Which database: the tenant router decides from the context's tier, the
 * shared one or the company's own. The company is set the same way in both,
 * so row-level security guards the dedicated database too.
 */
export async function forTenant<T>(env: DbEnv, tenant: TenantContext, run: (db: Db) => Promise<T>): Promise<T> {
  return inCompanyTransaction(connectionStringFor(env, tenant), tenant.orgId, run);
}

/** A company's row in the tenants catalog (migration 0008). */
export type CatalogRow = { tier: string; db_binding: string | null };

/**
 * Reads the company's row from the tenants catalog in the shared database,
 * or null if it has none. Called once per request by resolveTenant, before
 * there is a tenant context, with the orgId from the verified token. The
 * catalog is under row-level security too, so this transaction can see only
 * this company's own row.
 */
export async function readTenantCatalog(env: Pick<DbEnv, "HYPERDRIVE">, orgId: string): Promise<CatalogRow | null> {
  return inCompanyTransaction(env.HYPERDRIVE.connectionString, orgId, async (db) => {
    const { rows } = await db.query<CatalogRow>(
      `SELECT tier, db_binding FROM public.tenants WHERE org_id = $1`,
      [orgId],
    );
    return rows[0] ?? null;
  });
}

/** The one place that sets the company: one transaction, then commit. */
async function inCompanyTransaction<T>(connectionString: string, orgId: string, run: (db: Db) => Promise<T>): Promise<T> {
  return withSpan("db.transaction", {}, () => withClient(connectionString, async (db) => {
    await db.query("BEGIN");
    try {
      // The company is a parameter, never pasted into the SQL text.
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  }));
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
    safeConsole.error(JSON.stringify({ event: "db_error", code: errorCode(error) }));
  });

  await client.connect();
  try {
    return await run(client);
  } finally {
    // Close even when run() throws, so no socket is left open.
    closing = true;
    await client.end().catch((error: unknown) => {
      safeConsole.error(JSON.stringify({ event: "db_close_error", code: errorCode(error) }));
    });
  }
}

/**
 * Staging's sign-in database, for one request. `pool` is what Better Auth uses;
 * `d1` answers the few D1 calls our own sign-in queries make (prepare, bind,
 * first, all), so those queries stay the same in both modes. Idle connections
 * close after 100 ms, and `drain` keeps the request alive until they have.
 */
export function signInDatabase(connectionString: string): { pool: object; d1: object; drain: () => Promise<void> } {
  const pool = new Pool({ connectionString, max: 3, idleTimeoutMillis: 100, connectionTimeoutMillis: 10_000 });
  // As in withClient: an error on a connection we are closing is noise (the socket says it has been closed).
  // This listener is added before the pool's own, which closes a broken connection, so a real error is seen first.
  pool.on("connect", (client) => {
    let closing = false;
    const end = client.end.bind(client) as (...args: unknown[]) => unknown;
    client.end = ((...args: unknown[]) => {
      closing = true;
      return end(...args);
    }) as typeof client.end;
    client.on("error", (error) => {
      if (!closing) safeConsole.error(JSON.stringify({ event: "db_error", code: errorCode(error) }));
    });
  });
  // Logged above. Without a listener the pool's 'error' event would crash the request.
  pool.on("error", () => {});
  const prepare = (sql: string) => {
    let n = 0;
    const text = sql.replace(/\?/g, () => `$${++n}`);
    const statement = (values: unknown[]) => ({
      bind: (...next: unknown[]) => statement(next),
      all: async () => ({ results: (await pool.query(text, values)).rows }),
      first: async () => (await pool.query(text, values)).rows[0] ?? null,
    });
    return statement([]);
  };
  const drain = async () => {
    while (pool.totalCount > 0) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  return { pool, d1: { prepare }, drain };
}

/** The Postgres error code (SQLSTATE) or Node error code, without the message. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return error instanceof Error ? error.name : "unknown";
}
