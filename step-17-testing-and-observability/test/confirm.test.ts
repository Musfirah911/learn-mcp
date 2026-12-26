import { env } from "cloudflare:workers";
import { McpServer } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { copyDemoCompany } from "../db/seed";
import { CONFIRM_TTL_SECONDS, confirmationTokenField } from "../src/confirm/gate";
import { DECLINED, DETAILS_CHANGED, EXPIRED, MISSING, SOMEONE_ELSE, wordMismatch } from "../src/confirm/messages";
import { registerTenantTool } from "../src/tenant/tool";
import { asConnector, withOwnerDb } from "./db";
import { ADMIN_ONLY_TEXT, CAN_SHOW_FORMS, type ToolResult, callToolAs, orgIdOf, postRpcRaw } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// Destructive tools don't run on the model's say-so (SECURITY.md R1). The server asks the user first,
// and runs the tool only for a sealed confirmation from this user, for this tool and these arguments,
// that hasn't expired or been used. These tests send the requests by hand (postRpcRaw), so they see the
// question and every refusal; the other test files use postRpc, which answers the question like a user.

const testEnv = env as unknown as Env;

type Reply = ToolResult & {
  resultType?: string;
  requestState?: string;
  inputRequests?: { confirm?: { method: string; params: { message: string; requestedSchema: { properties: Record<string, unknown>; required: string[] } } } };
  _meta?: Record<string, { token?: string }>;
};

const text = (reply: Reply) => reply.content?.[0]?.text ?? "";

/** One tools/call, answering nothing: the reply is whatever the server sends first. */
async function call(
  user: SignedInUser,
  name: string,
  args: Record<string, unknown>,
  more: Record<string, unknown> = {},
  capabilities: Record<string, unknown> = CAN_SHOW_FORMS,
): Promise<Reply> {
  const { status, body } = await postRpcRaw<Reply>("tools/call", { name, arguments: args, ...more }, name, user.accessToken, capabilities);
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return body.result!;
}

/** The first call of a destructive tool, from a client that shows forms: it must come back as a question. */
async function ask(user: SignedInUser, name: string, args: Record<string, unknown>): Promise<Reply & { requestState: string }> {
  const reply = await call(user, name, args);
  expect(reply.resultType, JSON.stringify(reply)).toBe("input_required");
  expect(typeof reply.requestState).toBe("string");
  return reply as Reply & { requestState: string };
}

/** The retry, with the state the server sent and an answer to its form. */
const retry = (user: SignedInUser, name: string, args: Record<string, unknown>, state: string | undefined, answer?: unknown) =>
  call(user, name, args, { ...(state === undefined ? {} : { requestState: state }), ...(answer === undefined ? {} : { inputResponses: { confirm: answer } }) });

const typed = (word: string) => ({ action: "accept", content: { confirm_word: word } });

/** The first call from a client that can't show forms: a summary and a token, as an error result with nothing done. */
const askForToken = (user: SignedInUser, name: string, args: Record<string, unknown>) => call(user, name, args, {}, {});
const tokenOf = (reply: Reply) => {
  const token = reply._meta?.["stockroom/confirmation"]?.token;
  expect(token, JSON.stringify(reply)).toEqual(expect.any(String));
  return token!;
};
const withToken = (user: SignedInUser, name: string, args: Record<string, unknown>, token: string | undefined) =>
  call(user, name, { ...args, ...(token === undefined ? {} : { confirmation_token: token }) }, {}, {});

/** Changes one character in the middle of a sealed value, as someone editing it would. */
function tamper(sealed: string): string {
  const parts = sealed.split(".");
  const body = parts[1]!;
  parts[1] = `${body.slice(0, 5)}${body[5] === "A" ? "B" : "A"}${body.slice(6)}`;
  return parts.join(".");
}

const hasDraft = async (user: SignedInUser) =>
  (await callToolAs(user.accessToken, "view_draft")).structuredContent?.has_draft === true;
const startDraft = (user: SignedInUser) =>
  callToolAs(user.accessToken, "add_to_draft", { customer: "buyer@example.com", product: "Widget", quantity: 2 });

let alice: SignedInUser; // admin of company A
let carol: SignedInUser; // a member of company A
let bob: SignedInUser; // admin of company B
let orgA: string;

beforeAll(async () => {
  alice = await signInWithOAuth("confirm-alice@example.com");
  bob = await signInWithOAuth("confirm-bob@example.com");
  orgA = await orgIdOf(alice.userId);
  // Carol signs up with a company of her own, then is moved into Alice's as a member and connects again.
  const first = await signInWithOAuth("confirm-carol@example.com");
  await testEnv.AUTH_DB
    .prepare(`UPDATE "member" SET "organizationId" = ?, "role" = 'member' WHERE "userId" = ?`)
    .bind(orgA, first.userId)
    .run();
  carol = await signInWithOAuth("confirm-carol@example.com");
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgA)).toMatchObject({ copied: true }));
});

// ---------------------------------------------------------------------------

const CSV = "order_no,order_date,customer_email,product,quantity,unit_price\nA-1,2025-01-02,buyer@example.com,Widget,2,3.50";

const CASES = [
  { tool: "remove_member", args: { email: "nobody@example.com" }, word: "REMOVE", says: "nobody@example.com" },
  { tool: "update_company_settings", args: { currency: "EUR" }, word: "SETTINGS", says: "EUR" },
  { tool: "update_company_playbook", args: { monthly_revenue_target: 1234 }, word: "PLAYBOOK", says: "1234" },
  { tool: "add_policy_document", args: { document: "returns", text: "# Returns\n1. Returns are accepted within 30 days." }, word: "REPLACE", says: "returns" },
  { tool: "invite_member", args: { email: "newhire@example.com" }, word: "INVITE", says: "newhire@example.com" },
  { tool: "create_order", args: { customer: "buyer@example.com", items: [{ product: "Widget", quantity: 2 }] }, word: "ORDER", says: "2 x Widget" },
  { tool: "bulk_import_orders", args: { csv: CSV }, word: "IMPORT", says: "1 row" },
  { tool: "generate_sales_report", args: { from_year: 2024, to_year: 2025 }, word: "BUILD", says: "2024 to 2025" },
] as const;

describe("a destructive tool asks first, from a client that shows forms", () => {
  const count = (table: string) =>
    asConnector(orgA, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0]!.n);

  it.each(CASES)("$tool: a form that says what will happen and asks for $word, and nothing is done", async ({ tool, args, word, says }) => {
    const before = { orders: await count("orders"), reports: await count("sales_reports") };
    const asked = await ask(alice, tool, args);

    const form = asked.inputRequests?.confirm;
    expect(form?.method).toBe("elicitation/create");
    expect(form?.params.message).toContain(says);
    expect(form?.params.message).toContain(`type ${word}`);
    // One field, one word. Never a password, a token or payment details.
    expect(Object.keys(form!.params.requestedSchema.properties)).toEqual(["confirm_word"]);
    expect(form!.params.requestedSchema.required).toEqual(["confirm_word"]);
    expect(form!.params.message).not.toMatch(/password|secret|card number|payment/i);

    expect({ orders: await count("orders"), reports: await count("sales_reports") }).toEqual(before);
  });

  it("clear_draft and submit_draft say what is in the draft", async () => {
    await startDraft(alice);
    const clear = await ask(alice, "clear_draft", {});
    expect(clear.inputRequests?.confirm?.params.message).toMatch(/Discard your whole draft order for buyer@example\.com: 2 x Widget/);
    expect(clear.inputRequests?.confirm?.params.message).toContain("type DISCARD");
    const submit = await ask(alice, "submit_draft", {});
    expect(submit.inputRequests?.confirm?.params.message).toMatch(/real sales order for buyer@example\.com .*2 x Widget/);
    expect(submit.inputRequests?.confirm?.params.message).toContain("type SUBMIT");
    expect(await hasDraft(alice)).toBe(true);
    await callToolAs(alice.accessToken, "clear_draft"); // postRpc answers the question: leave nobody's draft behind
  });

  it("does not ask about things the tool would refuse or has nothing to do for", async () => {
    // A draft that isn't there, a report that isn't Alice's to see, a file with the wrong shape, a range that runs backwards.
    const none = await call(alice, "clear_draft", {});
    expect(none.resultType).not.toBe("input_required");
    expect(text(none)).toMatch(/no draft to discard/);

    const missing = await call(alice, "cancel_sales_report", { report_id: crypto.randomUUID() });
    expect(missing.resultType).not.toBe("input_required");
    expect(missing.isError).toBe(true);

    const badCsv = await call(alice, "bulk_import_orders", { csv: "not,the,right,header\n1,2,3,4" });
    expect(badCsv.resultType).not.toBe("input_required");
    expect(badCsv.isError).toBe(true);

    const backwards = await call(alice, "generate_sales_report", { from_year: 2025, to_year: 2024 });
    expect(backwards.resultType).not.toBe("input_required");
    expect(text(backwards)).toMatch(/can't be earlier than the first year/);
  });

  it("asks a member of the company about nothing an admin must do: the admins-only refusal comes first", async () => {
    for (const { tool, args } of CASES.filter((c) => ["remove_member", "invite_member", "update_company_settings", "update_company_playbook", "add_policy_document", "bulk_import_orders"].includes(c.tool))) {
      const reply = await call(carol, tool, args);
      expect(reply.resultType, tool).not.toBe("input_required");
      expect(reply.isError, tool).toBe(true);
      expect(text(reply), tool).toBe(ADMIN_ONLY_TEXT);
    }
  });
});

// ---------------------------------------------------------------------------

describe("the form path: what the retry has to prove", () => {
  it("runs the tool for the person who typed the word, and a word in any case works", async () => {
    await startDraft(alice);
    const asked = await ask(alice, "clear_draft", {});
    const done = await retry(alice, "clear_draft", {}, asked.requestState, typed("  discard "));
    expect(done.isError, text(done)).toBeFalsy();
    expect(text(done)).toMatch(/draft was discarded/);
    expect(await hasDraft(alice)).toBe(false);
  });

  it("sends no invitation until the person has confirmed it", async () => {
    const invitations = async () =>
      (await testEnv.AUTH_DB.prepare(`SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ? AND "email" = 'invitee@example.com'`).bind(orgA).first<{ n: number }>())!.n;
    const args = { email: "invitee@example.com", role: "member" };

    // A model that tries again and again without the user's yes gets a question each time, and no invitation.
    expect(await invitations()).toBe(0);
    const asked = await ask(alice, "invite_member", args);
    expect(asked.inputRequests?.confirm?.params.message).toMatch(/Invite invitee@example\.com to your company as a member/);
    expect(await invitations()).toBe(0);

    // A confirmation made for a member can't be used to invite an admin.
    const swapped = await retry(alice, "invite_member", { email: "invitee@example.com", role: "admin" }, asked.requestState, typed("INVITE"));
    expect(text(swapped)).toBe(DETAILS_CHANGED);
    expect(await invitations()).toBe(0);

    const done = await retry(alice, "invite_member", args, asked.requestState, typed("INVITE"));
    expect(done.isError, text(done)).toBeFalsy();
    expect(await invitations()).toBe(1);
  });

  it("changes a company setting only after the confirmation", async () => {
    const asked = await ask(alice, "update_company_settings", { currency: "EUR" });
    expect((await callToolAs(alice.accessToken, "get_company_settings")).structuredContent).not.toMatchObject({ currency: "EUR" });
    const done = await retry(alice, "update_company_settings", { currency: "EUR" }, asked.requestState, typed("SETTINGS"));
    expect(done.isError, text(done)).toBeFalsy();
    expect((await callToolAs(alice.accessToken, "get_company_settings")).structuredContent).toMatchObject({ currency: "EUR" });
  });

  describe("refuses, and changes nothing, when the state is", () => {
    beforeAll(async () => {
      await startDraft(alice);
      await startDraft(bob);
    });

    it("missing: an answer that comes with no state", async () => {
      const reply = await retry(alice, "clear_draft", {}, undefined, typed("DISCARD"));
      expect(reply.isError).toBe(true);
      expect(text(reply)).toBe(MISSING);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("altered", async () => {
      const asked = await ask(alice, "clear_draft", {});
      const reply = await retry(alice, "clear_draft", {}, tamper(asked.requestState), typed("DISCARD"));
      expect(text(reply)).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("made up", async () => {
      const reply = await retry(alice, "clear_draft", {}, "v1.e30.AAAA", typed("DISCARD"));
      expect(text(reply)).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("for different arguments", async () => {
      const asked = await ask(alice, "update_company_settings", { currency: "EUR" });
      const reply = await retry(alice, "update_company_settings", { currency: "USD" }, asked.requestState, typed("SETTINGS"));
      expect(text(reply)).toBe(DETAILS_CHANGED);
      expect((await callToolAs(alice.accessToken, "get_company_settings")).structuredContent).not.toMatchObject({ currency: "USD" });
    });

    it("for a different tool, even with the same arguments", async () => {
      // clear_draft and submit_draft both take no arguments: only the tool name tells them apart.
      const asked = await ask(alice, "clear_draft", {});
      const reply = await retry(alice, "submit_draft", {}, asked.requestState, typed("SUBMIT"));
      expect(text(reply)).toBe(DETAILS_CHANGED);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("expired", async () => {
      const asked = await ask(alice, "clear_draft", {});
      // Only the clock moves, so the access token and the rest of the request behave as usual.
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + (CONFIRM_TTL_SECONDS + 5) * 1000);
        const reply = await retry(alice, "clear_draft", {}, asked.requestState, typed("DISCARD"));
        expect(text(reply)).toBe(EXPIRED);
      } finally {
        vi.useRealTimers();
      }
      expect(await hasDraft(alice)).toBe(true);
    });

    it("another user's in the same company", async () => {
      const asked = await ask(alice, "clear_draft", {});
      const reply = await retry(carol, "clear_draft", {}, asked.requestState, typed("DISCARD"));
      expect(text(reply)).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("replayed by a user from another company", async () => {
      const asked = await ask(alice, "clear_draft", {});
      expect(await hasDraft(bob)).toBe(true);
      const reply = await retry(bob, "clear_draft", {}, asked.requestState, typed("DISCARD"));
      expect(reply.isError).toBe(true);
      expect(text(reply)).toBe(SOMEONE_ELSE);
      // Neither draft was touched: Bob's own, which his call would have cleared, and Alice's.
      expect(await hasDraft(bob)).toBe(true);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("a token from the two-call path, sent as the form's state", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      const reply = await retry(alice, "clear_draft", {}, token, typed("DISCARD"));
      expect(text(reply)).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });
  });

  describe("refuses, and changes nothing, when the answer is", () => {
    it("no, or the form was closed", async () => {
      await startDraft(alice);
      for (const action of ["decline", "cancel"]) {
        const asked = await ask(alice, "clear_draft", {});
        const reply = await retry(alice, "clear_draft", {}, asked.requestState, { action });
        expect(reply.isError).toBe(true);
        expect(text(reply)).toBe(DECLINED);
      }
      expect(await hasDraft(alice)).toBe(true);
    });

    it("a different word, or no word", async () => {
      for (const answer of [typed("YES"), typed(""), { action: "accept", content: {} }, { action: "accept", content: { confirm_word: 5 } }]) {
        const asked = await ask(alice, "clear_draft", {});
        const reply = await retry(alice, "clear_draft", {}, asked.requestState, answer);
        expect(reply.isError).toBe(true);
        expect(text(reply)).toBe(wordMismatch("DISCARD"));
      }
      expect(await hasDraft(alice)).toBe(true);
    });

    it("missing: the client sent the state back without asking the person, so it is asked again", async () => {
      const asked = await ask(alice, "clear_draft", {});
      const again = await retry(alice, "clear_draft", {}, asked.requestState, undefined);
      expect(again.resultType).toBe("input_required");
      expect(await hasDraft(alice)).toBe(true);
    });
  });

  it("works once: the same confirmation, sent again, is refused", async () => {
    await startDraft(alice);
    const asked = await ask(alice, "clear_draft", {});
    expect(text(await retry(alice, "clear_draft", {}, asked.requestState, typed("DISCARD")))).toMatch(/draft was discarded/);

    await startDraft(alice);
    const replay = await retry(alice, "clear_draft", {}, asked.requestState, typed("DISCARD"));
    expect(replay.isError).toBe(true);
    expect(text(replay)).toBe(SOMEONE_ELSE);
    expect(await hasDraft(alice)).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("the two-call path, for a client that can't show a form", () => {
  beforeAll(async () => {
    await startDraft(alice);
    await startDraft(bob);
  });

  it("first returns a summary and a token, as an error result, and does nothing", async () => {
    const first = await askForToken(alice, "clear_draft", {});
    expect(first.isError).toBe(true);
    expect(first.resultType).not.toBe("input_required");
    expect(text(first)).toContain(MISSING);
    expect(text(first)).toMatch(/Discard your whole draft order for buyer@example\.com: \d+ x Widget/);
    expect(text(first)).toContain(tokenOf(first));
    expect(await hasDraft(alice)).toBe(true);
  });

  it("a second call without the token only asks again", async () => {
    const again = await withToken(alice, "clear_draft", {}, undefined);
    expect(again.isError).toBe(true);
    expect(text(again)).toContain(MISSING);
    expect(await hasDraft(alice)).toBe(true);
  });

  it("a second call with the token runs the tool, once", async () => {
    await startDraft(alice);
    const token = tokenOf(await askForToken(alice, "clear_draft", {}));
    const done = await withToken(alice, "clear_draft", {}, token);
    expect(done.isError, text(done)).toBeFalsy();
    expect(text(done)).toMatch(/draft was discarded/);
    expect(await hasDraft(alice)).toBe(false);

    await startDraft(alice);
    const replay = await withToken(alice, "clear_draft", {}, token);
    expect(text(replay)).toBe(SOMEONE_ELSE);
    expect(await hasDraft(alice)).toBe(true);
  });

  describe("refuses, and changes nothing, when the token is", () => {
    it("altered or made up", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      expect(text(await withToken(alice, "clear_draft", {}, tamper(token)))).toBe(SOMEONE_ELSE);
      expect(text(await withToken(alice, "clear_draft", {}, "not-a-token"))).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("for different arguments", async () => {
      const token = tokenOf(await askForToken(alice, "update_company_settings", { currency: "GBP" }));
      expect(text(await withToken(alice, "update_company_settings", { currency: "USD" }, token))).toBe(DETAILS_CHANGED);
    });

    it("for a different tool", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      expect(text(await withToken(alice, "submit_draft", {}, token))).toBe(DETAILS_CHANGED);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("expired", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(Date.now() + (CONFIRM_TTL_SECONDS + 5) * 1000);
        expect(text(await withToken(alice, "clear_draft", {}, token))).toBe(EXPIRED);
      } finally {
        vi.useRealTimers();
      }
      expect(await hasDraft(alice)).toBe(true);
    });

    it("another user's in the same company", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      expect(text(await withToken(carol, "clear_draft", {}, token))).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("replayed by a user from another company", async () => {
      const token = tokenOf(await askForToken(alice, "clear_draft", {}));
      expect(await hasDraft(bob)).toBe(true);
      const reply = await withToken(bob, "clear_draft", {}, token);
      expect(reply.isError).toBe(true);
      expect(text(reply)).toBe(SOMEONE_ELSE);
      expect(await hasDraft(bob)).toBe(true);
      expect(await hasDraft(alice)).toBe(true);
    });

    it("a form's state, sent as the token", async () => {
      const asked = await ask(alice, "clear_draft", {});
      expect(text(await withToken(alice, "clear_draft", {}, asked.requestState))).toBe(SOMEONE_ELSE);
      expect(await hasDraft(alice)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------

describe("a destructive tool can't be registered without the gate", () => {
  const base = {
    title: "T",
    description: "T",
    outputSchema: z.object({}),
    access: "write" as const,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  };
  const handler = async () => ({ content: [] });

  it("refuses destructiveHint without confirm", () => {
    expect(() =>
      registerTenantTool(new McpServer({ name: "t", version: "0" }), "wipe", { ...base, inputSchema: z.strictObject({ confirmation_token: confirmationTokenField }) }, handler),
    ).toThrow(/must set confirm/);
  });

  it("refuses confirm without the confirmation_token field", () => {
    expect(() =>
      registerTenantTool(
        new McpServer({ name: "t", version: "0" }),
        "wipe",
        { ...base, inputSchema: z.strictObject({}), confirm: { word: "WIPE", describe: () => "Wipe it." } },
        handler,
      ),
    ).toThrow(/confirmation_token/);
  });

  it("accepts a destructive tool that sets both", () => {
    expect(() =>
      registerTenantTool(
        new McpServer({ name: "t", version: "0" }),
        "wipe",
        { ...base, inputSchema: z.strictObject({ confirmation_token: confirmationTokenField }), confirm: { word: "WIPE", describe: () => "Wipe it." } },
        handler,
      ),
    ).not.toThrow();
  });
});
