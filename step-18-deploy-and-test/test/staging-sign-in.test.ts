// Staging's mode: sign-in on Postgres (src/db/stores.ts), and production still on D1.
import { env, exports } from "cloudflare:workers";
import { getMigrations } from "better-auth/db/migration";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import { signInDatabase, withClient } from "../src/db/client";
import { withStores } from "../src/db/stores";
import { postRpcRaw } from "./helpers";
import { signInWithOAuth } from "./oauth";
import { setTenant } from "./tenants";

const mutable = env as unknown as Record<string, unknown>;
const d1 = (orgEmail: string) => (mutable.AUTH_DB as D1Database).prepare(`SELECT 1 AS n FROM "user" WHERE "email" = ?`).bind(orgEmail).first();
const call = (token: string, name: string) => postRpcRaw<{ content: { text: string }[] }>("tools/call", { name, arguments: {} }, name, token);

describe("production and local modes", () => {
  it("leave the env untouched and read no staging secret", async () => {
    const guarded = new Proxy(env as unknown as Env, {
      get(target, key) {
        if (String(key).includes("DATABASE_URL")) throw new Error("read a staging secret");
        return Reflect.get(target, key);
      },
    });
    expect(await withStores(guarded, () => {}, async (given) => given)).toBe(guarded);
    await signInWithOAuth("d1-user@example.com");
    expect(await d1("d1-user@example.com")).not.toBeNull();
  });
});

describe("staging mode", () => {
  const saved = { ...mutable };
  beforeAll(() => {
    mutable.SIGN_IN_STORE = "postgres";
    mutable.AUTH_DATABASE_URL = inject("signInDatabaseUrl");
    mutable.STAGING_DATABASE_URL = inject("connectorDatabaseUrl");
    mutable.STAGING_DATABASE_URL_ENTERPRISE_1 = inject("enterpriseConnectorDatabaseUrl");
  });
  afterAll(() => void (mutable.SIGN_IN_STORE = saved.SIGN_IN_STORE));

  async function join(email: string) {
    // signInWithOAuth's own catalog step reads D1, so here the company is registered from the token.
    const user = await signInWithOAuth(email);
    const orgId = (JSON.parse(atob(user.accessToken.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { org_id: string }).org_id;
    await setTenant(orgId, { tier: "shared" });
    return { ...user, orgId };
  }

  it("signs in on Postgres, keeps companies apart and refuses a removed member", async () => {
    const run = Date.now();
    const alice = await join(`alice-${run}@example.com`);
    const bob = await join(`bob-${run}@example.com`);
    expect(await d1(alice.email)).toBeNull(); // nothing went to D1

    const members = await call(alice.accessToken, "list_company_members");
    const text = JSON.stringify(members.body);
    expect(text).toContain(alice.email);
    expect(text).not.toContain(bob.email);
    expect(text).toMatch(/joinedAt":"\d{4}-/);
    expect(JSON.stringify((await call(bob.accessToken, "list_my_companies")).body)).not.toContain(`alice-${run}`);

    const { pool, drain } = signInDatabase(inject("signInDatabaseUrl"));
    await (pool as { query(sql: string, values: unknown[]): Promise<unknown> }).query(`DELETE FROM "member" WHERE "userId" = $1`, [alice.userId]);
    await drain();
    expect((await call(alice.accessToken, "list_company_members")).status).toBe(403);
  });

  it("has every table and column Better Auth needs", async () => {
    const { pool, drain } = signInDatabase(inject("signInDatabaseUrl"));
    const { toBeCreated, toBeAdded } = await getMigrations(createAuth({ ...(env as unknown as Env), AUTH_POOL: pool } as never).options);
    await drain();
    expect([...toBeCreated, ...toBeAdded].map((t) => t.table)).toEqual([]);
  });

  it("gives the sign-in role no way into a business database", async () => {
    const url = new URL(inject("signInDatabaseUrl"));
    url.pathname = new URL(inject("connectorDatabaseUrl")).pathname;
    await expect(withClient(url.toString(), async () => {})).rejects.toThrow(/permission denied/);
  });

  it.each([
    ["SIGN_IN_STORE", "sqlite"],
    ["AUTH_DATABASE_URL", ""],
    ["STAGING_DATABASE_URL", "postgresql://neondb_owner:x@localhost/neondb"],
  ])("stops with a plain sentence when %s is wrong", async (name, value) => {
    const before = mutable[name];
    mutable[name] = value;
    const response = await exports.default!.fetch("http://localhost/api/auth/get-session");
    mutable[name] = before;
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("isn't set up correctly");
  });
});
