import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth/auth";
import { PROTOCOL_VERSION, callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// SECURITY.md R14: an audit line for every tool call that ran (the `tool_call` line, now with who and when) and
// for every request turned away before a tool ran (`auth_refused`): no token, a token that isn't accepted, a
// removed member, a connection without the scope. One refusal writes exactly one line, with no token, no email
// address and no arguments. (The registration cap's line is in test/security-caps.test.ts.)

const testEnv = env as unknown as Env;
const ORIGIN = "http://localhost";
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
});
afterEach(() => void vi.restoreAllMocks());

const refusals = () => lines.filter((l) => l.includes('"event":"auth_refused"')).map((l) => JSON.parse(l) as Record<string, unknown>);
const toolCalls = () => lines.filter((l) => l.includes('"event":"tool_call"')).map((l) => JSON.parse(l) as Record<string, unknown>);

let nextId = 1;
/** One JSON-RPC request to /mcp, whatever the answer. */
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

function claimsOf(token: string): Record<string, unknown> {
  const [, payload] = token.split(".");
  return JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
}

/** A token signed with our own keys, with a real token's claims except what `override` changes. */
async function mint(real: Record<string, unknown>, override: Record<string, unknown>): Promise<string> {
  const { iat: _iat, nbf: _nbf, jti: _jti, ...claims } = real;
  const { token } = await createAuth(testEnv).api.signJWT({ body: { payload: { ...claims, ...override } } });
  return token;
}

/** Nothing a person could use against us: no token, no bearer header, no email address. */
function expectClean(line: Record<string, unknown>, secrets: string[] = []) {
  const text = JSON.stringify(line);
  expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]{8,}\./);
  expect(text).not.toMatch(/bearer/i);
  expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]/);
  for (const secret of secrets) expect(text).not.toContain(secret);
  for (const key of ["message", "token", "authorization", "email", "args", "arguments"]) expect(line, key).not.toHaveProperty(key);
}

describe("a request refused at the guard writes exactly one audit line", () => {
  let admin: SignedInUser;
  let real: Record<string, unknown>;

  beforeAll(async () => {
    admin = await signInWithOAuth("audit-admin@example.com");
    real = claimsOf(admin.accessToken);
  });

  it("no token: a 401, named anonymous, and no tool line", async () => {
    const response = await mcpFetch(undefined, "tools/list");
    expect(response.status).toBe(401);
    expect(refusals()).toEqual([{ event: "auth_refused", at: expect.stringMatching(ISO_TIME), actor: "anonymous", status: 401, reason: "no_token" }]);
    expect(toolCalls()).toEqual([]);
  });

  it("a made-up token: a 401 that doesn't repeat it", async () => {
    const fake = "made-up-token-value-0123456789";
    const response = await mcpFetch(fake, "tools/list");
    expect(response.status).toBe(401);
    expect(refusals()).toEqual([{ event: "auth_refused", at: expect.stringMatching(ISO_TIME), actor: "anonymous", status: 401, reason: "expired" }]);
    expectClean(refusals()[0]!, [fake]);
    expect(lines.join("\n")).not.toContain(fake);
  });

  it("an expired token", async () => {
    const token = await mint(real, { exp: Math.floor(Date.now() / 1000) - 60 });
    expect((await mcpFetch(token, "tools/list")).status).toBe(401);
    expect(refusals()).toEqual([{ event: "auth_refused", at: expect.stringMatching(ISO_TIME), actor: "anonymous", status: 401, reason: "expired" }]);
    expectClean(refusals()[0]!, [token]);
  });

  it("a token made for another service", async () => {
    const token = await mint(real, { aud: "https://learn-mcp-step-13.example.workers.dev/mcp" });
    expect((await mcpFetch(token, "tools/list")).status).toBe(401);
    expect(refusals()).toEqual([{ event: "auth_refused", at: expect.stringMatching(ISO_TIME), actor: "anonymous", status: 401, reason: "wrong_service" }]);
    expectClean(refusals()[0]!, [token]);
  });

  it("a removed member: a 403 that names the person and the company from the verified token", async () => {
    const removed = await signInWithOAuth("audit-removed@example.com");
    const orgId = await orgIdOf(removed.userId);
    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(removed.userId).run();

    expect((await mcpFetch(removed.accessToken, "tools/list")).status).toBe(403);
    expect(refusals()).toEqual([
      { event: "auth_refused", at: expect.stringMatching(ISO_TIME), actor: `user:${removed.userId}`, orgId, status: 403, reason: "not_a_member" },
    ]);
    expectClean(refusals()[0]!, [removed.accessToken, "audit-removed@example.com"]);
  });

  it("a connection without the scope: a 403 that names the tool, written before the tool runs", async () => {
    const readOnly = await signInWithOAuth("audit-readonly@example.com", "test-password-123", "openid offline_access sales:read");
    const orgId = await orgIdOf(readOnly.userId);

    const response = await mcpFetch(readOnly.accessToken, "tools/call", { name: "clear_draft", arguments: {} }, "clear_draft");
    expect(response.status).toBe(403);
    expect(refusals()).toEqual([
      {
        event: "auth_refused",
        at: expect.stringMatching(ISO_TIME),
        actor: `user:${readOnly.userId}`,
        orgId,
        tool: "clear_draft",
        status: 403,
        reason: "missing_scope",
      },
    ]);
    expectClean(refusals()[0]!, [readOnly.accessToken]);
    // The tool never ran, so it has no line of its own.
    expect(toolCalls()).toEqual([]);
  });

  it("a request that is allowed writes no refusal", async () => {
    expect((await mcpFetch(admin.accessToken, "tools/list")).status).toBe(200);
    expect(refusals()).toEqual([]);
  });
});

describe("a tool call that ran writes one line with who, when and how it went", () => {
  it("names the person as user:<id>, the time, the company, the tool and the outcome, and nothing from the arguments", async () => {
    const user = await signInWithOAuth("audit-caller@example.com");
    const orgId = await orgIdOf(user.userId);
    const probe = "zz-audit-probe-customer";

    await callToolAs(user.accessToken, "list_orders", { customer: probe });

    expect(toolCalls()).toHaveLength(1);
    const line = toolCalls()[0]!;
    expect(line).toEqual({
      event: "tool_call",
      at: expect.stringMatching(ISO_TIME),
      actor: `user:${user.userId}`,
      tool: "list_orders",
      orgId,
      userId: user.userId,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      outcome: "ok",
      result: "ok",
      errorType: null,
      durationMs: expect.any(Number),
    });
    expect(JSON.stringify(line)).not.toContain(probe);
    expectClean(line, [user.accessToken, "audit-caller@example.com"]);
    expect(refusals()).toEqual([]);
  }, 120_000);
});
