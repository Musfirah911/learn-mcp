import { env } from "cloudflare:workers";
import { type Db, withDb } from "../src/db/client";

/**
 * Runs `run` against this test run's own Neon database (see test/setup.ts),
 * through the same withDb() the tools use. Tests use it to plant rows and to
 * check what the tools wrote, always with a real Postgres.
 */
export function withTestDb<T>(run: (db: Db) => Promise<T>): Promise<T> {
  return withDb(env as unknown as Env, run);
}
