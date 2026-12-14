import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import { requireTenant } from "../src/tenant/context";
import { currentRole } from "../src/tenant/resolve";
import { PROTOCOL_VERSION, rpcReply } from "./helpers";
import { signInWithOAuth } from "./oauth";

const testEnv = env as unknown as Env & { BETTER_AUTH_SECRET: string };

/** A tools/list request to /mcp with whatever Authorization header we choose. */
function listTools(authorization?: string): Promise<Response> {
  return exports.default!.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

/** The company the user's personal company membership points at. */
async function personalOrgId(userId: string): Promise<string> {
  const row = await testEnv.AUTH_DB
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .first<{ organizationId: string }>();
  if (!row) throw new Error("user has no company");
  return row.organizationId;
}

describe("/mcp without a valid token", () => {
  it("answers 401 with a WWW-Authenticate header that points at the discovery metadata", async () => {
    const response = await listTools();

    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource');
  });

  it("answers 401 invalid_token for a token that isn't ours", async () => {
    const response = await listTools("Bearer not-a-real-token");

    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("refuses a token we signed but for a different resource (the audience check)", async () => {
    const { userId } = await signInWithOAuth("audience@example.com");
    const orgId = await personalOrgId(userId);
    // Correctly signed by our own keys, but its audience is another server.
    const { token } = await createAuth(testEnv).api.signJWT({
      body: { payload: { sub: userId, org_id: orgId, aud: "https://other-server.example/mcp", azp: "x" } },
    });

    const response = await listTools(`Bearer ${token}`);
    expect(response.status).toBe(401);
  });
});

describe("/mcp with a token from the real OAuth flow", () => {
  it("lets the request through", async () => {
    const { accessToken } = await signInWithOAuth("allowed@example.com");
    const reply = await rpcReply<{ tools: unknown[] }>("tools/list", {}, undefined, accessToken);
    expect(reply.result?.tools.length).toBeGreaterThan(0);
  });

  it("puts the chosen company into the token as org_id", async () => {
    const { userId, accessToken } = await signInWithOAuth("claims@example.com");
    const [, payload] = accessToken.split(".");
    const claims = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;

    expect(claims.sub).toBe(userId);
    expect(claims.org_id).toBe(await personalOrgId(userId));
    expect(claims.aud).toContain("http://localhost/mcp");
  });

  it("answers 403 once the user is removed from the company, though the token is still valid", async () => {
    const { userId, accessToken } = await signInWithOAuth("removed@example.com");
    expect((await rpcReply("tools/list", {}, undefined, accessToken)).result).toBeDefined();

    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(userId).run();

    const response = await listTools(`Bearer ${accessToken}`);
    expect(response.status).toBe(403);
  });
});

describe("the caller's role", () => {
  it("is read from the membership table on every request, so a demotion takes effect at once", async () => {
    const { userId } = await signInWithOAuth("demoted@example.com");
    const orgId = await personalOrgId(userId);
    expect(await currentRole(testEnv.AUTH_DB, userId, orgId)).toBe("admin");

    await testEnv.AUTH_DB
      .prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`)
      .bind(userId)
      .run();

    expect(await currentRole(testEnv.AUTH_DB, userId, orgId)).toBe("member");
    expect(await currentRole(testEnv.AUTH_DB, userId, "some-other-company")).toBeNull();
  });
});

describe("requireTenant", () => {
  it("returns the tenant context the guard attached", () => {
    const tenant = { userId: "u1", orgId: "o1", role: "member", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() };
    const ctx = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: tenant } } };
    expect(requireTenant(ctx)).toEqual(tenant);
  });

  it("fails closed when a request has no tenant context, or half of one", () => {
    expect(() => requireTenant({})).toThrow(/No one is signed in/);
    const half = { http: { authInfo: { token: "t", clientId: "c", scopes: [], extra: { orgId: "o1" } } } };
    expect(() => requireTenant(half)).toThrow(/No one is signed in/);
  });
});
