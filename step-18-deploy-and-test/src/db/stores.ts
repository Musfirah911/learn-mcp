import { withEnv } from "cloudflare:workers";
import { safeConsole } from "../observability";
import { signInDatabase } from "./client";

/**
 * The mode switch. "d1" (production and local) returns the Worker's env as it
 * is and reads nothing else. "postgres" (staging) reads the three connection
 * secrets and puts Neon behind the names the code already uses: AUTH_DB,
 * HYPERDRIVE and HYPERDRIVE_ENTERPRISE_1. Anything else, or a missing or wrong
 * secret, stops the request: it never falls back to another database.
 */
export class ConfigError extends Error {
  constructor() {
    super("Stockroom isn't set up correctly on our side, so nothing was changed. Please tell your administrator.");
    this.name = "ConfigError";
  }
}

/** `problem` names a setting, never a value. */
function fail(problem: string): never {
  safeConsole.error(JSON.stringify({ event: "config_error", problem }));
  throw new ConfigError();
}

/** The connection string in a secret, only if it signs in as the least-privilege role meant for it. */
function connection(env: Env, name: string, role: string): string {
  const value = (env as unknown as Record<string, unknown>)[name];
  if (typeof value !== "string" || !value) fail(`${name} is missing`);
  if (URL.parse(value)?.username !== role) fail(`${name} must sign in as ${role}`);
  return value;
}

export async function withStores<T>(env: Env, waitUntil: (work: Promise<unknown>) => void, run: (env: Env) => Promise<T>): Promise<T> {
  const mode = env.SIGN_IN_STORE as string | undefined;
  if (mode === "d1") return run(env);
  if (mode !== "postgres") fail("SIGN_IN_STORE must be d1 or postgres");
  // Presence only: their values are read where ARCHITECTURE.md says.
  if (!("BETTER_AUTH_SECRET" in env)) fail("BETTER_AUTH_SECRET is missing");
  if (!("REQUEST_STATE_SECRET" in env)) fail("REQUEST_STATE_SECRET is missing");

  const signIn = signInDatabase(connection(env, "AUTH_DATABASE_URL", "stockroom_auth"));
  const staging = {
    ...env,
    AUTH_DB: signIn.d1,
    AUTH_POOL: signIn.pool,
    HYPERDRIVE: { connectionString: connection(env, "STAGING_DATABASE_URL", "stockroom_connector") },
    HYPERDRIVE_ENTERPRISE_1: { connectionString: connection(env, "STAGING_DATABASE_URL_ENTERPRISE_1", "stockroom_connector") },
  } as unknown as Env;
  try {
    // withEnv covers the files that import `env` from cloudflare:workers.
    return (await withEnv(staging, () => run(staging))) as T;
  } finally {
    waitUntil(signIn.drain());
  }
}
