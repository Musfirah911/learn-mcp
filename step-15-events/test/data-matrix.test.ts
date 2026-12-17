import { beforeAll, describe, expect, it } from "vitest";
import { COMPARABLE_QUESTIONS, QUESTION_NAMES } from "../src/sales/questions";
import { SUMMARY_GROUPS } from "../src/sales/orders";
import { asConnector } from "./db";
import { type ToolResult, callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";
import {
  ALICE_CUSTOMER,
  ALICE_EMAIL,
  ALICE_MARKER,
  ALICE_ORDER_NO,
  ALICE_PRODUCT,
  type AliceIds,
  plantCompanies,
  showsAlice,
} from "./tenants";

/**
 * The data matrix (book lesson 19.12): act as one company against every table
 * and every tool, and find nothing of another company's.
 *
 * Everything here runs as stockroom_connector, the Worker's own role, which has
 * no BYPASSRLS: the SQL rows through asConnector(), the tool rows through /mcp,
 * whose HYPERDRIVE binding test/setup.ts points at the connector. Each row has
 * a positive half too (Alice does see her own rows), so a matrix that sees
 * nothing at all, because the company was never set, fails instead of passing.
 *
 * What the matrix can't catch is a query that forgets org_id but is saved by
 * row-level security; test/query-check.test.ts covers that.
 */

let alice: SignedInUser;
let bob: SignedInUser;
let aliceOrg: string;
let bobOrg: string;
let aliceIds: AliceIds;

beforeAll(async () => {
  alice = await signInWithOAuth("alice-matrix@example.com");
  bob = await signInWithOAuth("bob-matrix@example.com");
  aliceOrg = await orgIdOf(alice.userId);
  bobOrg = await orgIdOf(bob.userId);
  aliceIds = await plantCompanies(aliceOrg, bobOrg);
});

// ---------------------------------------------------------------------------
// SQL layer: every table
// ---------------------------------------------------------------------------

/** The tables a tool reads, so the connector has SELECT on them. */
const READABLE = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
];
/** The intermediate design steps, which no tool reads, so no grant at all. */
const NO_GRANT = ["staging.sales_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf"];

/** Runs one statement as the connector and returns how Postgres refused it, or null if it didn't. */
async function refusal(orgId: string | null, sql: string, params: unknown[] = []) {
  try {
    await asConnector(orgId, (db) => db.query(sql, params));
    return null;
  } catch (error) {
    const { code, message } = error as { code?: string; message?: string };
    return { code, message };
  }
}

const RLS_REFUSED = { code: "42501", message: expect.stringMatching(/row-level security/) };
const NO_PRIVILEGE = { code: "42501", message: expect.stringMatching(/permission denied/) };

describe.each(READABLE)("data matrix: %s", (table) => {
  const counts = (orgId: string | null) =>
    asConnector(orgId, async (db) => {
      const { rows } = await db.query<{ total: number; alice: number; bob: number }>(
        `SELECT count(*)::int AS total,
                (count(*) FILTER (WHERE org_id = $1))::int AS alice,
                (count(*) FILTER (WHERE org_id = $2))::int AS bob
         FROM ${table}`,
        [aliceOrg, bobOrg],
      );
      return rows[0]!;
    });

  it("shows Bob only his own rows, none of Alice's", async () => {
    const seen = await counts(bobOrg);
    expect(seen.alice).toBe(0);
    expect(seen.bob).toBeGreaterThan(0);
    expect(seen.total).toBe(seen.bob);
  });

  it("shows Alice her own rows, including the ones only she has", async () => {
    const seen = await counts(aliceOrg);
    expect(seen.alice).toBeGreaterThan(0);
    expect(seen.total).toBe(seen.alice);
  });

  it("shows nothing at all when no company is set", async () => {
    expect((await counts(null)).total).toBe(0);
  });
});

describe.each(NO_GRANT)("data matrix: %s", (table) => {
  it("refuses reading and writing to every company, for want of a grant", async () => {
    for (const orgId of [bobOrg, aliceOrg, null]) {
      expect(await refusal(orgId, `SELECT count(*) FROM ${table}`)).toMatchObject(NO_PRIVILEGE);
      expect(await refusal(orgId, `INSERT INTO ${table} (org_id) VALUES ($1)`, [orgId ?? bobOrg])).toMatchObject(NO_PRIVILEGE);
    }
  });
});

describe("data matrix: writing another company's rows", () => {
  const insertAliceOrder = (as: string | null) =>
    refusal(
      as,
      `INSERT INTO public.orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-2025-9900', $2, '2025-07-01')`,
      [aliceOrg, aliceIds.customerId],
    );
  const insertAliceLine = (as: string | null) =>
    refusal(
      as,
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 1, 1)`,
      [aliceOrg, aliceIds.orderId, aliceIds.spareProductId],
    );

  it("refuses Bob an order or an order line in Alice's company (WITH CHECK)", async () => {
    expect(await insertAliceOrder(bobOrg)).toMatchObject(RLS_REFUSED);
    expect(await insertAliceLine(bobOrg)).toMatchObject(RLS_REFUSED);
  });

  it("refuses the same with no company set", async () => {
    expect(await insertAliceOrder(null)).toMatchObject(RLS_REFUSED);
    expect(await insertAliceLine(null)).toMatchObject(RLS_REFUSED);
  });

  it("lets each company write its own (the positive half)", async () => {
    // As Alice, the very same two rows go in (and are rolled back).
    expect(await insertAliceOrder(aliceOrg)).toBeNull();
    expect(await insertAliceLine(aliceOrg)).toBeNull();
  });

  it("refuses moving a row to another company, and deleting, to everyone (no grant)", async () => {
    expect(await refusal(bobOrg, `UPDATE public.orders SET org_id = $1`, [aliceOrg])).toMatchObject(NO_PRIVILEGE);
    expect(await refusal(bobOrg, `DELETE FROM public.orders`)).toMatchObject(NO_PRIVILEGE);
  });
});

// ---------------------------------------------------------------------------
// Tool layer: every tool, every option
// ---------------------------------------------------------------------------

type Call = { name: string; args: Record<string, unknown> };

/** Calls a tool and requires a normal answer, not an error. */
async function answer(user: SignedInUser, { name, args }: Call): Promise<ToolResult> {
  const result = await callToolAs(user.accessToken, name, args);
  expect(result.isError, `${name} ${JSON.stringify(args)}: ${result.content[0]?.text}`).toBeFalsy();
  return result;
}

/** Every read-only call with nothing of Alice's in its arguments. */
const READ_CALLS: Call[] = [
  ...QUESTION_NAMES.map((question) => ({ name: "answer_business_question", args: { question } })),
  ...QUESTION_NAMES.map((question) => ({ name: "answer_business_question", args: { question, year: 2025, limit: 25 } })),
  ...COMPARABLE_QUESTIONS.map((question) => ({ name: "compare_designs", args: { question } })),
  { name: "describe_schema", args: {} },
  { name: "list_recent_events", args: { limit: 20 } },
  { name: "list_orders", args: { from: "2025-06-01", to: "2025-06-30", limit: 50 } },
  { name: "list_orders", args: { customer: "traders" } },
  { name: "list_orders", args: { product: "e", limit: 50 } },
  ...SUMMARY_GROUPS.map((group_by) => ({ name: "get_sales_summary", args: { group_by, limit: 25 } })),
  ...SUMMARY_GROUPS.map((group_by) => ({ name: "get_sales_summary", args: { group_by, from: "2025-06-01", to: "2025-06-30" } })),
];

/** Every page of list_orders, following the cursor, starting from `cursor`. */
async function allPages(user: SignedInUser, cursor?: string): Promise<ToolResult[]> {
  const pages: ToolResult[] = [];
  let next: string | null | undefined = cursor;
  do {
    const page = await answer(user, { name: "list_orders", args: { limit: 50, ...(next ? { cursor: next } : {}) } });
    pages.push(page);
    next = (page.structuredContent as { nextCursor: string | null }).nextCursor;
  } while (next && pages.length < 20);
  return pages;
}

describe("data matrix: every tool as Bob", () => {
  it("shows nothing of Alice's in any read tool, whatever the options", async () => {
    for (const call of READ_CALLS) {
      const result = await answer(bob, call);
      expect(showsAlice(JSON.stringify(result)), `${call.name} ${JSON.stringify(call.args)}`).toBe(false);
    }
  }, 300_000);

  it("pages through all of Bob's orders and none of Alice's", async () => {
    const pages = await allPages(bob);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(showsAlice(JSON.stringify(page))).toBe(false);
  }, 300_000);

  it("finds nothing when Bob searches for Alice's names", async () => {
    // The reply repeats the filter, so look at the orders found, not the text.
    for (const args of [
      { customer: ALICE_CUSTOMER },
      { customer: ALICE_EMAIL },
      { product: ALICE_PRODUCT },
      { customer: ALICE_MARKER },
    ]) {
      const page = (await answer(bob, { name: "list_orders", args })).structuredContent as {
        orders: unknown[];
        matching: { orders: number };
      };
      expect(page.orders, JSON.stringify(args)).toEqual([]);
      expect(page.matching.orders).toBe(0);
    }
  });

  it("refuses Bob a cursor copied from Alice, worded like a broken cursor", async () => {
    const aliceFirst = (await answer(alice, { name: "list_orders", args: { limit: 5 } })).structuredContent as {
      nextCursor: string;
    };
    const copied = await callToolAs(bob.accessToken, "list_orders", { cursor: aliceFirst.nextCursor });
    const broken = await callToolAs(bob.accessToken, "list_orders", { cursor: "not-a-cursor" });
    expect(copied.isError).toBe(true);
    expect(copied.structuredContent).toBeUndefined();
    expect(copied.content[0]?.text).toBe(broken.content[0]?.text);
    expect(showsAlice(JSON.stringify(copied))).toBe(false);
  });

  it("can't order Alice's customer or product, and can't tell they exist", async () => {
    const text = async (args: Record<string, unknown>) => {
      const result = await callToolAs(bob.accessToken, "create_order", args);
      expect(result.isError).toBe(true);
      return result.content[0]!.text;
    };
    // The reply quotes the name it was given, so compare it with a made-up name in the same place.
    const sameAsMadeUp = (reply: string, name: string, madeUp: string, madeUpReply: string) =>
      expect(reply.replace(name, "<name>")).toBe(madeUpReply.replace(madeUp, "<name>"));

    for (const name of [ALICE_CUSTOMER, ALICE_EMAIL]) {
      const items = [{ product: "Cordless Drill 18V", quantity: 1 }];
      sameAsMadeUp(await text({ customer: name, items }), name, "Nobody Ltd", await text({ customer: "Nobody Ltd", items }));
    }
    const customer = "accounts@alnoortraders.example"; // Bob's own copy of a demo customer
    sameAsMadeUp(
      await text({ customer, items: [{ product: ALICE_PRODUCT, quantity: 1 }] }),
      ALICE_PRODUCT,
      "No Such Widget",
      await text({ customer, items: [{ product: "No Such Widget", quantity: 1 }] }),
    );

    // And nothing was written in either company.
    const ordersIn2026 = (org: string) =>
      asConnector(org, async (db) =>
        (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders WHERE order_date >= '2026-01-01'`)).rows[0]!.n,
      );
    expect(await ordersIn2026(bobOrg)).toBe(0);
    expect(await ordersIn2026(aliceOrg)).toBe(0);
  });
});

describe("data matrix: the positive half, as Alice", () => {
  it("lists her own marker order", async () => {
    const page = (await answer(alice, { name: "list_orders", args: { customer: "zz-alice" } })).structuredContent as {
      orders: { order_no: string; customer: string }[];
    };
    expect(page.orders).toEqual([expect.objectContaining({ order_no: ALICE_ORDER_NO, customer: ALICE_CUSTOMER })]);
  });

  it("ranks her marker customer and product first", async () => {
    const first = async (call: Call, column: string) => {
      const rows = ((await answer(alice, call)).structuredContent as { rows: Record<string, unknown>[] }).rows;
      return rows[0]?.[column];
    };
    expect(await first({ name: "get_sales_summary", args: { group_by: "customer" } }, "customer")).toBe(ALICE_CUSTOMER);
    expect(await first({ name: "get_sales_summary", args: { group_by: "product" } }, "product")).toBe(ALICE_PRODUCT);
    expect(await first({ name: "answer_business_question", args: { question: "top_customers" } }, "customer")).toBe(ALICE_CUSTOMER);
  });

  it("shows her marker row in the old spreadsheet", async () => {
    const result = await answer(alice, { name: "compare_designs", args: { question: "top_customers" } });
    expect(showsAlice(JSON.stringify((result.structuredContent as { flat: unknown }).flat))).toBe(true);
  });

  it("counts exactly her extra rows in describe_schema", async () => {
    const rows = async (user: SignedInUser) =>
      ((await answer(user, { name: "describe_schema", args: {} })).structuredContent as { tables: { rows: number }[] }).tables.map(
        (t) => t.rows,
      );
    const bobRows = await rows(bob);
    expect(bobRows.every((n) => n > 0)).toBe(true);
    // One customer, category, product, order, order line and spreadsheet row.
    expect(await rows(alice)).toEqual(bobRows.map((n) => n + 1));
  });
});
