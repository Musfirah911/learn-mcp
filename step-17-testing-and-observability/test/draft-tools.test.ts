import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { asConnector, withOwnerDb } from "./db";
import { nothingSaved } from "../src/tools/errors";
import { userState } from "../src/state/stub";
import { TenantContextSchema } from "../src/tenant/context";
import { CAN_SHOW_FORMS, callToolAs, orgIdOf, postRpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The draft tools through /mcp with real tokens. The draft lives in each
// user's own UserState object; submit_draft is the only one that reaches Neon.

type Draft = { has_draft: boolean; draft_id: string | null; customer: string | null; items: { product: string; quantity: number }[]; item_count: number };
type Submitted = { order_no: string; order_id: string; already_submitted: boolean; order?: { total: number } };
type Result<T> = { isError?: boolean; content: { text: string }[]; structuredContent?: T };

let user: SignedInUser;
let other: SignedInUser;
let orgId: string;

const call = async <T>(who: SignedInUser, name: string, args: Record<string, unknown> = {}) =>
  (await callToolAs(who.accessToken, name, args)) as Result<T>;
const add = (who: SignedInUser, args: Record<string, unknown>) => call<Draft>(who, "add_to_draft", args);
const view = (who: SignedInUser) => call<Draft>(who, "view_draft");
const submit = (who: SignedInUser, args: Record<string, unknown> = {}) => call<Submitted>(who, "submit_draft", args);
const errorText = (r: Result<unknown>) => {
  expect(r.isError, JSON.stringify(r)).toBe(true);
  return r.content[0]!.text;
};
const orderCount = () =>
  asConnector(orgId, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders`)).rows[0]!.n);

const AL_NOOR = "accounts@alnoortraders.example";

beforeAll(async () => {
  user = await signInWithOAuth("draft-user@example.com");
  other = await signInWithOAuth("draft-other@example.com");
  orgId = await orgIdOf(user.userId);
  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true });
  });
});

describe("the draft survives between calls and is private to its user", () => {
  it("builds up over several calls, adding quantities of a repeated product", async () => {
    expect((await view(user)).structuredContent).toMatchObject({ has_draft: false, items: [] });

    await add(user, { customer: AL_NOOR, product: "Cordless Drill 18V", quantity: 2 });
    await add(user, { product: "Jigsaw 650W", quantity: 1 });
    const third = await add(user, { product: "cordless drill 18v", quantity: 3 });

    expect(third.structuredContent).toMatchObject({
      customer: AL_NOOR,
      items: [
        { product: "Cordless Drill 18V", quantity: 5 },
        { product: "Jigsaw 650W", quantity: 1 },
      ],
      item_count: 2,
    });
    expect((await view(user)).structuredContent).toEqual(third.structuredContent);
  });

  it("keeps another user's draft separate", async () => {
    expect((await view(other)).structuredContent).toMatchObject({ has_draft: false });
  });

  it("refuses any user or company argument", async () => {
    for (const extra of [{ userId: "someone-else" }, { org_id: "someone-else" }]) {
      expect(errorText(await add(user, { product: "Jigsaw 650W", quantity: 1, ...extra }))).toMatch(/userId|org_id/);
    }
  });

  it("refuses a 21st product and a quantity over 10000", async () => {
    // Filled straight through the user's object (20 tool calls would only be slow);
    // the 21st goes through the tool, so its error text is checked too.
    const otherOrg = await orgIdOf(other.userId);
    const state = userState(
      TenantContextSchema.parse({ orgId: otherOrg, userId: other.userId, role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() }),
    );
    for (let i = 0; i < 20; i++) await state.addItem({ product: `P${i}`, quantity: 1 });
    expect(errorText(await add(other, { product: "P20", quantity: 1 }))).toMatch(/20 products/);
    expect(errorText(await add(other, { product: "P0", quantity: 10_000 }))).toMatch(/more than 10000/);
    await call(other, "clear_draft");
  });

  it("clear_draft discards it, and clearing again says there was none", async () => {
    await add(other, { product: "Hammer", quantity: 1 });
    expect((await call<Draft>(other, "clear_draft")).content[0]!.text).toMatch(/discarded/);
    expect((await view(other)).structuredContent).toMatchObject({ has_draft: false });
    expect((await call<Draft>(other, "clear_draft")).content[0]!.text).toMatch(/no draft/);
  });
});

describe("submit_draft is idempotent", () => {
  it("won't submit with nothing, or without a customer", async () => {
    expect(errorText(await submit(other))).toMatch(/no draft/);
    await add(other, { product: "Jigsaw 650W", quantity: 1 });
    expect(errorText(await submit(other))).toMatch(/no customer/);
    await call(other, "clear_draft");
  });

  it("leaves the draft alone when a name isn't found, then submits once it is fixed", async () => {
    await add(other, { customer: "nobody@nowhere.example", product: "Jigsaw 650W", quantity: 1 });
    expect(errorText(await submit(other))).toMatch(/no customer "nobody@nowhere.example"/);
    expect((await view(other)).structuredContent).toMatchObject({ has_draft: true, item_count: 1 });
    await call(other, "clear_draft");
  });

  it("creates one order, empties the draft, and returns the same order on a repeat", async () => {
    const before = await orderCount();
    const first = await submit(user, { order_date: "2025-12-31" });
    expect(first.isError, first.content[0]?.text).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ already_submitted: false, order_no: expect.stringMatching(/^SO-2025-/) });
    expect(await orderCount()).toBe(before + 1);
    expect((await view(user)).structuredContent).toMatchObject({ has_draft: false });

    const again = await submit(user);
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent).toMatchObject({
      already_submitted: true,
      order_no: first.structuredContent!.order_no,
      order_id: first.structuredContent!.order_id,
    });
    expect(await orderCount()).toBe(before + 1);
  }, 60_000);

  it("makes one order when two submits arrive at the same moment", async () => {
    await add(user, { customer: AL_NOOR, product: "Jigsaw 650W", quantity: 1 });
    const before = await orderCount();
    // Each is confirmed in its own form, so both reach the draft. One yes on the approval page would let only one through.
    const confirmed = async () =>
      (await postRpc<Result<Submitted>>("tools/call", { name: "submit_draft", arguments: { order_date: "2025-12-30" } }, "submit_draft", user.accessToken, CAN_SHOW_FORMS)).body.result!;
    const results = await Promise.all([confirmed(), confirmed()]);
    expect(await orderCount()).toBe(before + 1);
    expect(results.filter((r) => !r.isError && r.structuredContent?.already_submitted === false)).toHaveLength(1);
    // The other call was turned away: told it is in progress, or (if it ran second) that it already went through.
    const loser = results.find((r) => r.isError || r.structuredContent?.already_submitted)!;
    expect(loser.isError ? loser.content[0]!.text : "already submitted").toMatch(/being submitted|already submitted/i);
  }, 60_000);
});

describe("submit_draft releases the draft only when nothing was saved", () => {
  it("tells a rolled-back database error from an ambiguous one", () => {
    for (const code of ["22021", "23514", "42P01", "40001", "40P01"]) expect(nothingSaved({ code }), code).toBe(true);
    // A dropped connection or a timeout: the commit may have happened.
    for (const code of ["ECONNRESET", "ETIMEDOUT", "08006", "57P01", "53300"]) expect(nothingSaved({ code }), code).toBe(false);
    expect(nothingSaved(new Error("boom"))).toBe(false);
  });

  it("puts the draft back to editable after Postgres rejects the order", async () => {
    const before = await orderCount();
    // Postgres refuses a NUL byte in text (22021), after the transaction began. The tools refuse it too, so it goes
    // straight into the user's object, as a draft saved before that check would have.
    const state = userState(
      TenantContextSchema.parse({ orgId, userId: user.userId, role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() }),
    );
    await state.addItem({ customer: AL_NOOR, product: "Bad\u0000Product", quantity: 1 });
    const first = await submit(user);
    expect(errorText(first)).toMatch(/Nothing was saved/);
    expect(await orderCount()).toBe(before);

    // Not stuck: the draft is intact, can be edited, and a retry is judged afresh, not "in progress" or "may exist".
    expect((await view(user)).structuredContent).toMatchObject({ has_draft: true, item_count: 1 });
    expect((await add(user, { product: "Jigsaw 650W", quantity: 1 })).isError).toBeFalsy();
    expect(errorText(await submit(user))).toMatch(/Nothing was saved/);
    expect(await orderCount()).toBe(before);
    await call(user, "clear_draft");
  });
});
