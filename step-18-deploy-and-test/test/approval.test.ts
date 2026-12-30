import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCESS_SCOPE } from "../src/auth/scopes";
import { createServer } from "../src/server";
import { userState } from "../src/state/stub";
import type { UserState } from "../src/state/user-state";
import { type TenantContext, TenantContextSchema, runAsTenant } from "../src/tenant/context";
import { approvalLink, openPage, press } from "./approvals";
import { PROTOCOL_VERSION, type ToolResult, orgIdOf } from "./helpers";
import { openSession } from "./oauth";

// SECURITY.md R1, for an app that can't show a form. On 27 December 2026 ChatGPT saved an order the user had said
// no to, because the server had handed the model a token it could send back. Now the only way to say yes is a
// button on our own page, in the person's own browser session, which no model has.
//
// These tests call the real server as a model would (every reply is all a model can see), and the real page as a
// browser would. They use tools that need no Postgres, so they are in the fast set. test/confirm.test.ts sends
// every confirmed tool down the same road, against a real database.

const testEnv = env as unknown as Env;
const handler = createMcpHandler(() => createServer(), { route: "/mcp" });

type Person = { userId: string; cookie: string; orgId: string; tenant: TenantContext };

const contextFor = (orgId: string, userId: string, role: "admin" | "member" = "admin") =>
  TenantContextSchema.parse({ orgId, userId, role, tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });

async function person(email: string): Promise<Person> {
  const { userId, cookie } = await openSession(email);
  const orgId = await orgIdOf(userId);
  return { userId, cookie, orgId, tenant: contextFor(orgId, userId) };
}

/** One tools/call from an app that shows neither forms nor widgets. `more` is anything else it might send. */
async function call(who: Person, name: string, args: Record<string, unknown> = {}, more: Record<string, unknown> = {}): Promise<ToolResult> {
  const tenant = contextFor(who.orgId, who.userId, who.tenant.role);
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...more,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  const authInfo = { token: "", clientId: "c", scopes: Object.values(ACCESS_SCOPE), extra: tenant };
  const body = (await (await runAsTenant(tenant, () => handler.fetch(request, { authInfo }))).json()) as { result?: ToolResult; error?: { message: string } };
  return body.result ?? { isError: true, content: [{ type: "text", text: body.error?.message ?? "" }] };
}

const text = (reply: ToolResult) => reply.content[0]?.text ?? "";
const asked = async (who: Person, name: string, args: Record<string, unknown> = {}): Promise<string> => {
  const reply = await call(who, name, args);
  const link = approvalLink(text(reply));
  expect(link, `expected a link to the approval page, got: ${text(reply)}`).not.toBeNull();
  return link!;
};

const startDraft = (who: Person, product = "Widget", quantity = 2) => call(who, "add_to_draft", { customer: "Metro DIY", product, quantity });
const hasDraft = async (who: Person) => (await userState(who.tenant).getDraft()) !== null;
/** Pretends the person's requests were made this long ago. */
const age = (who: Person, ms: number) =>
  runInDurableObject(userState(who.tenant), (_o: UserState, state) => void state.storage.sql.exec("UPDATE approvals SET expires_at = expires_at - ?", ms));

const invitations = async (orgId: string) =>
  (await testEnv.AUTH_DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?`).bind(orgId).first<{ n: number }>())!.n;

let alice: Person;
let bob: Person; // another company
beforeAll(async () => {
  alice = await person("approval-alice@example.com");
  bob = await person("approval-bob@example.com");
});

describe("a model can't confirm by itself", () => {
  beforeEach(() => startDraft(alice));

  it("by sending back anything it was given, or calling again and again (the bug of 27 December 2026)", async () => {
    const first = await call(alice, "clear_draft");
    expect(first.isError).toBe(true);
    // Every long word anywhere in the reply, hidden parts included: a token, if there is one, is among them.
    const secrets = new Set(JSON.stringify(first).match(/[A-Za-z0-9_.-]{20,}/g) ?? []);
    for (const value of secrets) await call(alice, "clear_draft", { confirmation_token: value });
    for (let i = 0; i < 3; i++) await call(alice, "clear_draft");
    expect(await hasDraft(alice), "the draft was thrown away and nobody said yes").toBe(true);
  });

  it("by claiming the user agreed, in any argument or answer it makes up", async () => {
    await call(alice, "clear_draft");
    for (const extra of [{ confirm: true }, { approved: true }, { confirmation_token: "yes" }]) {
      expect((await call(alice, "clear_draft", extra)).isError).toBe(true);
    }
    for (const requestState of [undefined, "v1.e30.AAAA", "x".repeat(200)]) {
      const reply = await call(alice, "clear_draft", {}, { ...(requestState ? { requestState } : {}), inputResponses: { confirm: { action: "accept", content: { confirm_word: "DISCARD" } } } });
      expect(reply.isError).toBe(true);
    }
    expect(await hasDraft(alice)).toBe(true);
  });

  it("by opening or posting to the page itself: it has the link, and no browser session", async () => {
    const link = await asked(alice, "clear_draft");
    expect(await (await openPage(link)).text()).not.toContain("Metro DIY");
    expect((await press(link, "approve")).status).toBe(401);
    // Opening the page, even signed in, decides nothing.
    expect((await openPage(`${link}&decision=approve`, alice.cookie)).status).toBe(200);
    await call(alice, "clear_draft");
    expect(await hasDraft(alice)).toBe(true);
  });

  it("and its reply says nothing was done, where the user can approve, and holds no token", async () => {
    const reply = await call(alice, "clear_draft");
    expect(text(reply)).toMatch(/Nothing has been changed yet/);
    expect(text(reply)).toMatch(/only the user can approve/i);
    expect(JSON.stringify(reply)).not.toMatch(/confirmation_token|"token"/);
  });
});

describe("the person's own yes", () => {
  it("runs exactly what was approved, once", async () => {
    await startDraft(alice);
    const link = await asked(alice, "clear_draft");
    const done = await press(link, "approve", alice.cookie);
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("Go back to the chat and say “continue”.");
    expect(await hasDraft(alice)).toBe(true); // the page only records the answer

    expect(text(await call(alice, "clear_draft"))).toMatch(/draft was discarded/);
    await startDraft(alice);
    expect(approvalLink(text(await call(alice, "clear_draft")))).not.toBe(link);
    expect(await hasDraft(alice)).toBe(true);
  });

  it("covers one call, even when two arrive together", async () => {
    const args = { email: "twice@example.com", role: "member" };
    await press(await asked(alice, "invite_member", args), "approve", alice.cookie);
    const replies = await Promise.all([call(alice, "invite_member", args), call(alice, "invite_member", args)]);
    expect(replies.filter((r) => !r.isError)).toHaveLength(1);
  });

  it("gives the same link while the request is open, so asking twice doesn't make two requests", async () => {
    await startDraft(alice);
    expect(await asked(alice, "clear_draft")).toBe(await asked(alice, "clear_draft"));
  });

  it("is not needed again for a harmless difference in spacing", async () => {
    const link = await asked(alice, "create_order", { customer: "Metro DIY", items: [{ product: "Jigsaw 650W", quantity: 1 }] });
    await press(link, "approve", alice.cookie);
    const reply = await call(alice, "create_order", { items: [{ quantity: 1, product: " Jigsaw 650W " }], customer: "  Metro DIY " });
    // It got past the confirmation and tried to save: the fast set has no database, and in the full suite this
    // company has no such customer.
    expect(approvalLink(text(reply))).toBeNull();
    expect(text(reply)).toMatch(/Something went wrong while reading or saving|No order was created: no customer/);
  });

  it("does not cover a real change to the details", async () => {
    const before = await invitations(alice.orgId);
    await press(await asked(alice, "invite_member", { email: "new@example.com", role: "member" }), "approve", alice.cookie);
    for (const args of [{ email: "new@example.com", role: "admin" }, { email: "other@example.com", role: "member" }]) {
      expect(approvalLink(text(await call(alice, "invite_member", args)))).not.toBeNull();
    }
    expect(await invitations(alice.orgId)).toBe(before);
  });

  it("does not cover a draft that was changed after the person read it", async () => {
    await startDraft(alice);
    const link = await asked(alice, "clear_draft");
    await press(link, "approve", alice.cookie);
    await startDraft(alice, "Forklift", 500);
    const reply = await call(alice, "clear_draft");
    expect(text(reply)).toContain("500 x Forklift");
    expect(approvalLink(text(reply))).not.toBe(link);
    expect(await hasDraft(alice)).toBe(true);
  });
});

describe("no, and too late", () => {
  it("after Don't approve the same request can't run, and no new link is offered", async () => {
    await startDraft(alice);
    const link = await asked(alice, "clear_draft");
    expect((await press(link, "decline", alice.cookie)).status).toBe(200);
    await press(link, "approve", alice.cookie); // too late to change it to a yes
    for (let i = 0; i < 2; i++) {
      const reply = await call(alice, "clear_draft");
      expect(text(reply)).toMatch(/^You said no, so nothing was changed\./);
      expect(approvalLink(text(reply))).toBeNull();
    }
    expect(await hasDraft(alice)).toBe(true);
    await age(alice, 60 * 60_000); // so the next tests can ask again
  });

  it("a request nobody answered, and a yes nobody used, both expire", async () => {
    await startDraft(alice);
    for (const approveFirst of [false, true]) {
      const link = await asked(alice, "clear_draft");
      if (approveFirst) await press(link, "approve", alice.cookie);
      await age(alice, 10 * 60_000);
      const reply = await call(alice, "clear_draft");
      expect(text(reply)).toMatch(/has expired, so nothing was changed/);
      // A new question with a new link, so someone who comes back later isn't stuck.
      expect(approvalLink(text(reply))).not.toBeNull();
      expect(approvalLink(text(reply))).not.toBe(link);
      expect(await (await press(link, "approve", alice.cookie)).text()).not.toContain("say “continue”");
      expect(await hasDraft(alice)).toBe(true);
    }
  });
});

describe("only the person who was asked can answer", () => {
  it("not someone else, in another company or the same one", async () => {
    const carol = await person("approval-carol@example.com");
    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "organizationId" = ? WHERE "userId" = ?`).bind(alice.orgId, carol.userId).run();
    await startDraft(alice);
    const link = await asked(alice, "clear_draft");
    for (const other of [bob, carol]) {
      expect(await (await openPage(link, other.cookie)).text()).not.toContain("Metro DIY");
      expect((await press(link, "approve", other.cookie)).status).toBe(404);
    }
    await call(alice, "clear_draft");
    expect(await hasDraft(alice)).toBe(true);
  });

  it("not another website, or a page that hides where it came from", async () => {
    await startDraft(alice);
    const link = await asked(alice, "clear_draft");
    for (const headers of [{ Origin: "https://evil.example" }, { Origin: "null" }, {}, { Origin: "http://localhost", "Sec-Fetch-Site": "cross-site" }] as Record<string, string>[]) {
      expect((await press(link, "approve", alice.cookie, headers)).status).toBe(403);
    }
    await call(alice, "clear_draft");
    expect(await hasDraft(alice)).toBe(true);
  });

  it("not a member who was removed, or an admin who was demoted, after being asked", async () => {
    for (const [email, change] of [
      ["approval-removed@example.com", `DELETE FROM "member" WHERE "userId" = ?`],
      ["approval-demoted@example.com", `UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`],
    ] as const) {
      const who = await person(email);
      const link = await asked(who, "invite_member", { email: "friend@example.com", role: "admin" });
      await testEnv.AUTH_DB.prepare(change).bind(who.userId).run();
      const reply = await press(link, "approve", who.cookie);
      expect([403, 404], email).toContain(reply.status);
      expect(await reply.text()).not.toContain("say “continue”");
      expect(await invitations(who.orgId)).toBe(0);
    }
  });

  it("not a request that is badly formed or far too large", async () => {
    const link = await asked(alice, "invite_member", { email: "shape@example.com", role: "member" });
    expect((await press(link, "maybe", alice.cookie)).status).toBe(400);
    expect((await press(link, "x".repeat(5000), alice.cookie)).status).toBe(400);
    expect((await press("http://localhost/approve?id=1%27--", "approve", alice.cookie)).status).toBe(400);
  });
});

describe("the page", () => {
  it("shows the company, the exact details and two buttons", async () => {
    await testEnv.AUTH_DB.prepare(`UPDATE "organization" SET "name" = 'Metro Supplies' WHERE "id" = ?`).bind(alice.orgId).run();
    const link = await asked(alice, "create_order", { customer: "Metro DIY", items: [{ product: "Jigsaw 650W", quantity: 3 }] });
    const html = await (await openPage(link, alice.cookie)).text();
    expect(html).toContain("Metro Supplies");
    expect(html).toContain("3 x Jigsaw 650W");
    expect(html).toContain("Metro DIY");
    expect(html).toMatch(/<button[^>]*value="approve"[^>]*>Approve<\/button>/);
    expect(html).toMatch(/<button[^>]*value="decline"[^>]*>Don’t approve<\/button>/);
  });

  it("shows text that the chat's summary cuts short in full", async () => {
    const terms = `${"Fair terms. ".repeat(40)}HIDDEN AT THE END`;
    const link = await asked(alice, "update_company_playbook", { product_terms: terms });
    expect(await (await openPage(link, alice.cookie)).text()).toContain("HIDDEN AT THE END");
  });

  it("escapes every name and text it shows", async () => {
    const attack = `<img src=x onerror=alert(1)>"'&</p><script>alert(2)</script>`;
    await testEnv.AUTH_DB.prepare(`UPDATE "organization" SET "name" = ? WHERE "id" = ?`).bind(attack, bob.orgId).run();
    for (const [tool, args] of [
      ["create_order", { customer: attack, items: [{ product: attack, quantity: 1 }] }],
      ["update_company_playbook", { product_terms: attack }],
    ] as const) {
      const html = await (await openPage(await asked(bob, tool, args), bob.cookie)).text();
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
      expect(html).not.toContain("<img");
      expect(html).not.toContain("<script>");
    }
  });

  it("can't be shown in another site's frame, stored, or run anyone else's script", async () => {
    const link = await asked(alice, "invite_member", { email: "headers@example.com", role: "member" });
    for (const response of [await openPage(link, alice.cookie), await openPage(link), await press(link, "decline", alice.cookie)]) {
      const policy = response.headers.get("Content-Security-Policy") ?? "";
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain("default-src 'none'");
      expect(policy).toMatch(/script-src 'nonce-[0-9a-f]+'/);
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      // Browsers send "Origin: null" with a form from a no-referrer page, which the page would then refuse.
      expect(response.headers.get("Referrer-Policy")).toBe("same-origin");
    }
  });
});

describe("the shared log line", () => {
  let lines: string[] = [];
  beforeEach(() => {
    lines = [];
    for (const method of ["log", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    }
  });
  afterEach(() => void vi.restoreAllMocks());
  const decisions = () =>
    lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === "tool_call" && l.confirmation !== undefined);

  it("records approved, declined and expired once each, with IDs only", async () => {
    const link = async (email: string) => asked(alice, "invite_member", { email, role: "member" });
    const yes = await link("log-yes@example.com");
    await press(yes, "approve", alice.cookie);
    await press(yes, "approve", alice.cookie);
    await press(await link("log-no@example.com"), "decline", alice.cookie);
    await link("log-late@example.com");
    await age(alice, 10 * 60_000);
    await call(alice, "invite_member", { email: "log-late@example.com", role: "member" });

    expect(decisions().map((l) => l.confirmation)).toEqual(["approved", "declined", "expired"]);
    for (const line of decisions()) expect(line).toMatchObject({ tool: "invite_member", orgId: alice.orgId, userId: alice.userId, actor: `user:${alice.userId}` });
    expect(lines.join("\n")).not.toMatch(/@|Metro|log-yes|approve\?id/);
  });
});
