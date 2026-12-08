import { Client } from "pg";

/**
 * The only file in src/ that imports the database driver.
 *
 * Tools call withDb() and never touch `pg` themselves, so how we connect lives
 * in one place. Step 6 changes this file alone: the connection string comes
 * from Hyperdrive instead of a secret, and each transaction sets the company
 * for row-level security here.
 *
 * Why node-postgres (`pg`): it is the driver Neon recommends for Workers once
 * Hyperdrive sits in front of the database (step 6), and it speaks the normal
 * Postgres protocol over a TCP socket, which Workers support.
 */

/** What withDb needs from the Worker's env. */
export type DbEnv = { DATABASE_URL: string };

/** A connected client, as tools see it. Only `query` is needed. */
export type Db = Pick<Client, "query">;

/**
 * Opens a connection, runs `run`, and always closes the connection.
 *
 * One new connection per call, never a client kept in a module variable: a
 * Worker must not keep anything in memory between requests (book lesson
 * 17.4), and a socket opened for one request can't be reused by another.
 *
 * In step 5 DATABASE_URL connects as the branch's owner role. Step 6 moves the
 * Worker to a least-privilege connector role, and only the migrations keep
 * the owner role.
 */
export async function withDb<T>(env: DbEnv, run: (db: Db) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: env.DATABASE_URL,
    // Neon may need a moment to wake a branch that scaled to zero, but a tool
    // call shouldn't hang for ever if the database is down.
    connectionTimeoutMillis: 10_000,
  });

  // Set once we start closing; see the 'error' listener below.
  let closing = false;

  // Without a listener, an error on an idle connection (Neon closing it, the
  // network dropping) is an unhandled 'error' event that crashes the request.
  // With one, it is logged and the query in progress fails normally.
  client.on("error", (error) => {
    // While closing, Postgres answers our Terminate by closing the socket, and
    // the Workers socket then reports "This socket has been closed". pg only
    // ignores teardown errors coded ECONNRESET or EPIPE, so this one reaches
    // us. The result is already in hand, so it is noise, not a failure.
    if (closing) return;
    console.error(JSON.stringify({ event: "db_error", message: String(error) }));
  });

  await client.connect();
  try {
    return await run(client);
  } finally {
    // Close even when run() throws, so no socket is left open.
    closing = true;
    await client.end().catch((error: unknown) => {
      console.error(JSON.stringify({ event: "db_close_error", message: String(error) }));
    });
  }
}
