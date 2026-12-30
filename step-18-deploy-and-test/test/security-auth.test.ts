import { env, exports } from "cloudflare:workers";
import { organization } from "better-auth/plugins";
import { beforeAll, describe, expect, it } from "vitest";
import { DISABLED_ORGANIZATION_PATHS, KEPT_ORGANIZATION_PATHS, ORGANIZATION_OPTIONS, createAuth } from "../src/auth/auth";
import { EXPIRED_MESSAGE, WRONG_SERVICE_MESSAGE, guardMcp } from "../src/auth/guard";
import { ACCESS_SCOPE, RESOURCE_SCOPES, SCOPE_DESCRIPTIONS, type ToolAccess, insufficientScopeMessage } from "../src/auth/scopes";
import { ADMIN_ONLY_TEXT, PROTOCOL_VERSION, orgIdOf, postRpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// Step 16, instruction 3 (SECURITY.md R4, R5, R6 and R10): what the front door
// of the server does with a token, which scope each tool needs, what the
// consent page shows, and which Better Auth endpoints are open.

const testEnv = env as unknown as Env;
const ORIGIN = "http://localhost";

// ------------------------------------------------------------------ helpers

/** Better Auth's JSON API as a browser would call it, with an optional session cookie. */
function authPost(path: string, body: unknown, cookie?: string): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

function authGet(path: string, cookie?: string): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, { headers: { Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) } }),
  );
}

/** Signs a user up (or in) the way the sign-in page does, returning their session cookie. */
async function browserSession(email: string, password = "test-password-123"): Promise<{ userId: string; cookie: string }> {
  let response = await authPost("/sign-up/email", { name: email.split("@")[0], email, password });
  if (response.status !== 200) response = await authPost("/sign-in/email", { email, password });
  expect(response.status, await response.clone().text()).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  return { userId: user.id, cookie };
}

/** One JSON-RPC request to /mcp, whatever the answer, with the whole Response (headers included). */
let nextId = 1;
function mcpFetch(token: string | undefined, method: string, params: Record<string, unknown> = {}, name?: string): Promise<Response> {
  return exports.default!.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0" },
        },
      },
    }),
  });
}

/** tools/call with arguments no tool accepts (every input is a strict object), so a call that gets past the guards does nothing. */
const probe = (token: string, tool: string) => mcpFetch(token, "tools/call", { name: tool, arguments: { __probe: 1 } }, tool);

function claimsOf(token: string): Record<string, unknown> {
  const [, payload] = token.split(".");
  return JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
}

/**
 * A token signed with our own keys, with the claims of a real one except what
 * `override` changes. Only that one thing differs, so a refusal is about it.
 */
async function mint(real: Record<string, unknown>, override: Record<string, unknown>): Promise<string> {
  const { iat: _iat, nbf: _nbf, jti: _jti, ...claims } = real;
  const { token } = await createAuth(testEnv).api.signJWT({ body: { payload: { ...claims, ...override } } });
  return token;
}

const now = () => Math.floor(Date.now() / 1000);

/** What the WWW-Authenticate header of a response says. */
function challengeOf(response: Response) {
  const header = response.headers.get("WWW-Authenticate") ?? "";
  const param = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(header)?.[1];
  return { header, error: param("error"), description: param("error_description"), scope: param("scope"), metadata: param("resource_metadata") };
}

async function rpcErrorMessage(response: Response): Promise<string> {
  return ((await response.clone().json()) as { error?: { message?: string } }).error?.message ?? "";
}

// ------------------------------------------------------------------ R10 (1/2)

describe("R10: sign-up and invitations still work with the organization endpoints locked down", () => {
  it("sign-up still creates the user's personal company, with the new user as its admin", async () => {
    const { userId } = await browserSession("r10-signup@example.com");

    const row = await testEnv.AUTH_DB
      .prepare(
        `SELECT o."name" AS name, o."slug" AS slug, m."role" AS role
           FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
          WHERE m."userId" = ?`,
      )
      .bind(userId)
      .all<{ name: string; slug: string; role: string }>();
    expect(row.results).toEqual([
      { name: "r10-signup's company", slug: `personal-${userId.toLowerCase()}`, role: "admin" },
    ]);
  });

  it("an admin can invite with invite_member, and the invitee can accept on the invitation page", async () => {
    const admin = await signInWithOAuth("r10-admin@example.com");
    const adminOrg = await orgIdOf(admin.userId);

    const invited = await postRpc<{ structuredContent: { accept_url: string }; isError?: boolean }>(
      "tools/call",
      { name: "invite_member", arguments: { email: "r10-invitee@example.com" } },
      "invite_member",
      admin.accessToken,
    );
    expect(invited.body.result?.isError).toBeFalsy();
    const invitationId = new URL(invited.body.result!.structuredContent.accept_url).searchParams.get("id")!;
    expect(invitationId).toBeTruthy();

    // The invitee signs up, an operator verifies the address (Stockroom sends no email), and they accept.
    const invitee = await browserSession("r10-invitee@example.com");
    await testEnv.AUTH_DB.prepare(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`).bind(invitee.userId).run();

    // The invitation page reads it through /organization/get-invitation, which stays open.
    const read = await authGet(`/organization/get-invitation?id=${invitationId}`, invitee.cookie);
    expect(read.status, await read.clone().text()).toBe(200);

    const accepted = await authPost("/organization/accept-invitation", { invitationId }, invitee.cookie);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const member = await testEnv.AUTH_DB
      .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(invitee.userId, adminOrg)
      .first();
    expect(member).toEqual({ role: "member" });
  });

  it("the endpoints the sign-in pages use stay open: list, set-active and reject-invitation", async () => {
    const { userId, cookie } = await browserSession("r10-pages@example.com");
    const orgId = (await testEnv.AUTH_DB
      .prepare(`SELECT "organizationId" AS id FROM "member" WHERE "userId" = ?`)
      .bind(userId)
      .first<{ id: string }>())!.id;

    const list = await authGet("/organization/list", cookie);
    expect(list.status, await list.clone().text()).toBe(200);
    expect(((await list.json()) as { id: string }[]).map((o) => o.id)).toEqual([orgId]);

    const active = await authPost("/organization/set-active", { organizationId: orgId }, cookie);
    expect(active.status, await active.clone().text()).toBe(200);

    // Not a real invitation: what matters is that the path answers from the plugin, not with our 404.
    const reject = await authPost("/organization/reject-invitation", { invitationId: "nope" }, cookie);
    expect(await reject.text()).not.toBe("Not Found");
  });
});

// ------------------------------------------------------------------ R10 (2/2)

describe("R10: the other organization endpoints are off", () => {
  it("every disabled path answers 404, whether it is called with GET or POST, even with a session", async () => {
    const { cookie } = await browserSession("r10-off@example.com");
    for (const path of DISABLED_ORGANIZATION_PATHS) {
      const viaGet = await authGet(path, cookie);
      const viaPost = await authPost(path, { name: "x", slug: "x", organizationId: "x", email: "x@example.com", role: "member" }, cookie);
      expect([path, viaGet.status, await viaGet.text()]).toEqual([path, 404, "Not Found"]);
      expect([path, viaPost.status, await viaPost.text()]).toEqual([path, 404, "Not Found"]);
    }
  });

  it("a signed-in user can't create a company or invite themselves into one through the HTTP API", async () => {
    const { cookie } = await browserSession("r10-create@example.com");
    const created = await authPost("/organization/create", { name: "Mine", slug: "mine-r10" }, cookie);
    expect(created.status).toBe(404);
    expect(await testEnv.AUTH_DB.prepare(`SELECT 1 FROM "organization" WHERE "slug" = 'mine-r10'`).first()).toBeNull();
  });

  it("every endpoint the organization plugin has is either kept open or switched off, so a new one can't slip in", () => {
    const paths = Object.values(organization(ORGANIZATION_OPTIONS).endpoints)
      .map((endpoint) => endpoint.path as string | undefined)
      .filter((path): path is string => typeof path === "string");
    const decided = new Set<string>([...KEPT_ORGANIZATION_PATHS, ...DISABLED_ORGANIZATION_PATHS]);
    expect(paths.filter((path) => !decided.has(path))).toEqual([]);
    // And nothing is on both lists.
    expect(KEPT_ORGANIZATION_PATHS.filter((path) => (DISABLED_ORGANIZATION_PATHS as readonly string[]).includes(path))).toEqual([]);
  });
});

// ------------------------------------------------------------------ R6

describe("R6: every token is checked for issuer, audience and expiry, and nothing passes it on", () => {
  let real: Record<string, unknown>;
  let user: SignedInUser;

  beforeAll(async () => {
    user = await signInWithOAuth("r6@example.com");
    real = claimsOf(user.accessToken);
  });

  it("lets through a token signed by us for this server and not expired (the control for the cases below)", async () => {
    const response = await mcpFetch(await mint(real, {}), "tools/list");
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it("refuses a token made for another audience, such as a sibling step's /mcp, with a 401 in plain words", async () => {
    const token = await mint(real, { aud: "https://learn-mcp-step-13.example.workers.dev/mcp" });
    const response = await mcpFetch(token, "tools/list");

    expect(response.status).toBe(401);
    const challenge = challengeOf(response);
    expect(challenge.error).toBe("invalid_token");
    expect(challenge.description).toBe(WRONG_SERVICE_MESSAGE);
    expect(challenge.metadata).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(await rpcErrorMessage(response)).toBe(WRONG_SERVICE_MESSAGE);
  });

  it("refuses a token from another issuer", async () => {
    const response = await mcpFetch(await mint(real, { iss: "https://other.example/api/auth" }), "tools/list");

    expect(response.status).toBe(401);
    expect(challengeOf(response).description).toBe(WRONG_SERVICE_MESSAGE);
    expect(await rpcErrorMessage(response)).toBe(WRONG_SERVICE_MESSAGE);
  });

  it("refuses an expired token", async () => {
    const response = await mcpFetch(await mint(real, { exp: now() - 60 }), "tools/list");

    expect(response.status).toBe(401);
    const challenge = challengeOf(response);
    expect(challenge.error).toBe("invalid_token");
    expect(challenge.description).toBe(EXPIRED_MESSAGE);
    expect(await rpcErrorMessage(response)).toBe(EXPIRED_MESSAGE);
  });

  it("refuses a token that isn't one of ours, and a request with no token, with the reconnect message", async () => {
    const garbage = await mcpFetch("not-a-real-token", "tools/list");
    expect(garbage.status).toBe(401);
    expect(await rpcErrorMessage(garbage)).toBe(EXPIRED_MESSAGE);

    const none = await mcpFetch(undefined, "tools/list");
    expect(none.status).toBe(401);
    expect(await rpcErrorMessage(none)).toBe(EXPIRED_MESSAGE);
    // No token means no error code (RFC 6750), but the client is still told where to sign in and what to ask for.
    const challenge = challengeOf(none);
    expect(challenge.error).toBeUndefined();
    expect(challenge.metadata).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    expect(challenge.scope?.split(" ").sort()).toEqual([...RESOURCE_SCOPES].sort());
  });

  it("keeps the user's token out of what handlers receive", async () => {
    let seen: { token: string; scopes: string[]; clientId: string } | undefined;
    const request = new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${user.accessToken}`, Host: "localhost" } });

    const response = await guardMcp(testEnv, request, async (_req, authInfo) => {
      seen = { token: authInfo.token, scopes: authInfo.scopes, clientId: authInfo.clientId };
      return new Response("ok");
    });

    expect(response.status, await response.clone().text()).toBe(200);
    expect(seen?.token).toBe("");
    // The rest of what the SDK's scope check reads is still there.
    expect(seen?.scopes).toEqual(expect.arrayContaining([...RESOURCE_SCOPES]));
    expect(seen?.clientId).not.toBe("");
  });
});

// ------------------------------------------------------------------ R5

/** What every tool needs. Written out here, not read from src/, so adding or changing a tool takes a decision in this file. */
const EXPECTED_ACCESS: Record<string, ToolAccess> = {
  answer_business_question: "read",
  compare_designs: "read",
  describe_schema: "read",
  find_products: "read",
  get_company_settings: "read",
  get_import_status: "read",
  get_report_status: "read",
  get_sales_summary: "read",
  list_my_companies: "read",
  list_orders: "read",
  list_recent_events: "read",
  open_order_form: "read",
  search_sales_policy: "read",
  view_draft: "read",
  add_to_draft: "write",
  cancel_sales_report: "write",
  clear_draft: "write",
  create_order: "write",
  generate_sales_report: "write",
  start_sales_report: "write",
  submit_draft: "write",
  add_policy_document: "admin",
  approve_report: "admin",
  bulk_import_orders: "admin",
  invite_member: "admin",
  list_company_members: "admin",
  remove_member: "admin",
  update_company_playbook: "admin",
  update_company_settings: "admin",
};

const ACCESS_CLASSES = Object.keys(ACCESS_SCOPE) as ToolAccess[];

describe("R5: each tool needs its scope, on top of the user's role", () => {
  let admin: SignedInUser;
  let real: Record<string, unknown>;

  beforeAll(async () => {
    admin = await signInWithOAuth("r5-admin@example.com");
    real = claimsOf(admin.accessToken);
  });

  it("the real OAuth flow gives an app exactly the scopes it asks for and the user approves", async () => {
    const readOnly = await signInWithOAuth("r5-readonly@example.com", "test-password-123", "openid offline_access sales:read");
    expect((claimsOf(readOnly.accessToken).scope as string).split(" ").sort()).toEqual(["offline_access", "openid", "sales:read"]);

    expect((real.scope as string).split(" ").sort()).toEqual(["offline_access", "openid", ...RESOURCE_SCOPES].sort());
  });

  it("every tool is in the table above, and the table has no tool that doesn't exist", async () => {
    const reply = (await (await mcpFetch(await mint(real, {}), "tools/list")).json()) as { result: { tools: { name: string }[] } };
    expect(reply.result.tools.map((tool) => tool.name).sort()).toEqual(Object.keys(EXPECTED_ACCESS).sort());
  });

  it("answers 403 with an insufficient_scope challenge naming the right scope, for every tool and every wrong scope set", async () => {
    const tools = Object.entries(EXPECTED_ACCESS);
    // A few at a time: each request reads the company's catalog row from Neon.
    for (let start = 0; start < tools.length; start += 6) {
      await Promise.all(
        tools.slice(start, start + 6).map(async ([tool, access]) => {
          // A token holding the other two classes but not this tool's.
          const others = ACCESS_CLASSES.filter((c) => c !== access).map((c) => ACCESS_SCOPE[c]);
          const token = await mint(real, { scope: ["openid", ...others].join(" ") });
          const response = await probe(token, tool);

          expect([tool, response.status]).toEqual([tool, 403]);
          const challenge = challengeOf(response);
          expect([tool, challenge.error, challenge.scope]).toEqual([tool, "insufficient_scope", ACCESS_SCOPE[access]]);
          expect([tool, challenge.description]).toEqual([tool, insufficientScopeMessage(access)]);
          expect(challenge.metadata).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
        }),
      );
    }
  });

  it("lets a call through the scope check when the token holds just that tool's scope", async () => {
    const tools = Object.entries(EXPECTED_ACCESS);
    for (let start = 0; start < tools.length; start += 6) {
      await Promise.all(
        tools.slice(start, start + 6).map(async ([tool, access]) => {
          const token = await mint(real, { scope: `openid ${ACCESS_SCOPE[access]}` });
          const response = await probe(token, tool);
          // Past the guards: the arguments are refused by the tool's own strict schema, with a normal 200 reply.
          expect([tool, response.status]).toEqual([tool, 200]);
        }),
      );
    }
  });

  it("answers the first message in plain words for a token with no /mcp scope at all", async () => {
    const none = await signInWithOAuth("r5-none@example.com", "test-password-123", "openid offline_access");
    const response = await probe(none.accessToken, "list_orders");
    expect(response.status).toBe(403);
    expect(challengeOf(response).description).toBe(
      "Your connection wasn't given permission to do this. Reconnect Stockroom and allow access to reading your sales data when it asks.",
    );
  });

  it("is checked before the tool runs, so a refused write changes nothing", async () => {
    const none = await signInWithOAuth("r5-write@example.com", "test-password-123", "openid sales:read");
    const response = await mcpFetch(none.accessToken, "tools/call", { name: "clear_draft", arguments: {} }, "clear_draft");
    expect(response.status).toBe(403);
    expect(challengeOf(response).scope).toBe("sales:write");
  });

  it("leaves tools/list open to any valid token: it names tools but runs none", async () => {
    const response = await mcpFetch(await mint(real, { scope: "openid" }), "tools/list");
    expect(response.status).toBe(200);
  });

  it("is only half of the check: with every scope, a member is still refused an admin tool by the role in the database", async () => {
    const member = await signInWithOAuth("r5-member@example.com");
    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(member.userId).run();

    const response = await mcpFetch(member.accessToken, "tools/call", { name: "list_company_members", arguments: {} }, "list_company_members");
    expect(response.status).toBe(200);
    const result = ((await response.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(ADMIN_ONLY_TEXT);
  });

  it("lets an admin with every scope use a read, a write and an admin tool", async () => {
    for (const [tool, access] of [["list_my_companies", "read"], ["clear_draft", "write"], ["list_company_members", "admin"]] as const) {
      const response = await mcpFetch(admin.accessToken, "tools/call", { name: tool, arguments: {} }, tool);
      const result = ((await response.json()) as { result?: { isError?: boolean } }).result;
      expect([tool, access, response.status, result?.isError]).toEqual([tool, access, 200, undefined]);
    }
  });
});

// ------------------------------------------------------------------ R4

describe("R4: Dynamic Client Registration stays, and the consent page names the app and where it goes", () => {
  it("advertises client ID metadata documents with `none` in token_endpoint_auth_methods_supported, so Claude picks CIMD", async () => {
    const response = await authGet("/.well-known/oauth-authorization-server");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;

    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    // DCR is kept as the fallback for clients without CIMD.
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.scopes_supported).toEqual(expect.arrayContaining([...RESOURCE_SCOPES]));
  });

  it("registers an app that has never signed in, which is what DCR is for", async () => {
    const response = await authPost("/oauth2/register", {
      client_name: "Acme Notes",
      redirect_uris: ["https://acme.example/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    expect(response.status, await response.clone().text()).toBe(201);
  });

  it("gives the consent page what it shows: the app's name, the return address in the signed query, and the scopes", async () => {
    const { cookie } = await browserSession("r4-consent@example.com");
    const registered = await authPost("/oauth2/register", {
      client_name: "Acme Notes",
      redirect_uris: ["https://acme.example/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://acme.example/callback",
      scope: "openid sales:read",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      state: "s",
      resource: `${ORIGIN}/mcp`,
    }).toString();
    const redirect = await exports.default!.fetch(new Request(authorize, { headers: { Cookie: cookie }, redirect: "manual" }));
    const consent = new URL(redirect.headers.get("Location") ?? "", ORIGIN);
    expect(consent.pathname).toBe("/consent");
    expect(consent.searchParams.get("redirect_uri")).toBe("https://acme.example/callback");
    expect(consent.searchParams.get("scope")).toBe("openid sales:read");
    // The query is signed, so the address can't be swapped on the way to the page.
    expect(consent.searchParams.get("sig")).toBeTruthy();

    const client = await authGet(`/oauth2/public-client?client_id=${clientId}`, cookie);
    expect(client.status, await client.clone().text()).toBe(200);
    expect(((await client.json()) as { client_name: string }).client_name).toBe("Acme Notes");
  });

  it("the consent page itself asks for the name, shows the host, lists each scope in words, and shows only text", async () => {
    const response = await exports.default!.fetch(new Request(`${ORIGIN}/consent`));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(html).toContain('id="client-name"');
    expect(html).toContain('id="redirect"');
    expect(html).toContain("/api/auth/oauth2/public-client?client_id=");
    expect(html).toContain('params.get("redirect_uri")');
    for (const scope of RESOURCE_SCOPES) expect(html).toContain(JSON.stringify(SCOPE_DESCRIPTIONS[scope]));
    // Names and addresses come from outside, so they are only ever set as text, never as HTML.
    expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
  });
});
