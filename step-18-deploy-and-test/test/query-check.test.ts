/// <reference types="vite/client" />
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../src/db/client";
import { findAnomalies, flatRowCount } from "../src/sales/anomalies";
import { type CreateOrderOutcome, createOrder } from "../src/sales/create-order";
import { type OrderFilters, decodeCursor, listOrders } from "../src/sales/orders";
import { SUMMARY_GROUPS, salesSummary } from "../src/sales/orders";
import { QUESTIONS, QUESTION_NAMES, runQuestion } from "../src/sales/questions";
import { describeTables } from "../src/sales/schema";
import { nearestPassages, nearestProducts, replacePolicyDocument } from "../src/search/queries";
import { testEmbed } from "../src/search/test-embedder";
import { TEST_MODEL, toVectorLiteral } from "../src/search/vectors";
import {
  deleteOldEvents,
  eventsAfter,
  findEvent,
  insertEvent,
  latestSeq,
  lockEvents,
  markPublished,
  monthAgainstTarget,
  recentEvents,
  unpublishedEvents,
} from "../src/events/store";
import { readPlaybook, upsertPlaybook } from "../src/sales/playbook";
import { readSettings, updateSettings } from "../src/sales/settings";
import { asConnector, withOwnerDb } from "./db";
import { ALICE_CUSTOMER, ALICE_MARKER, ALICE_PRODUCT, plantCompanies, showsAlice } from "./tenants";

/**
 * The query check: does every business query filter by org_id itself?
 *
 * Row-level security hides a missing `WHERE org_id = $1`: the connector still
 * sees only one company, so the data matrix stays green. This check takes the
 * policies away. It runs each query twice with Bob's company as $1:
 *
 *   1. as stockroom_connector, under row-level security, with Bob's company set;
 *   2. as neondb_owner, which BYPASSES row-level security, with no company set.
 *
 * A query that filters by org_id gives the same answer both ways. One that
 * leans on row-level security sees every company's rows the second time, so
 * its answer changes (more rows, bigger counts or sums) or shows Alice's
 * marker rows. Every query the tools run lives in src/sales/, src/search/queries.ts or src/events/store.ts, and a guard at
 * the end keeps it that way, so this file can import and run them all.
 */

const run = Math.random().toString(36).slice(2, 10);
const aliceOrg = `org_qc_alice_${run}`;
const bobOrg = `org_qc_bob_${run}`;

const RULE = "Sales staff may give a discount of up to 10% without asking";
const DESCRIPTION = "A sturdy gadget that seals pipe joints against leaks";

const byFor = (orgId: string) => ({ orgId, userId: "user-qc", requestId: crypto.randomUUID() });

beforeAll(async () => {
  await plantCompanies(aliceOrg, bobOrg);
  // One policy document and one product description each, with Alice's marked.
  // Planted as the owner with the company set, as db/seed.ts writes.
  await withOwnerDb(async (db) => {
    for (const [org, mark] of [[aliceOrg, `${ALICE_MARKER} `], [bobOrg, ""]] as const) {
      await db.query("BEGIN");
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
      await db.query(`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, 'discounts', 'Discounts')`, [org]);
      await db.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'discounts', 3, $2, $3::vector, $4)`,
        [org, mark + RULE, toVectorLiteral(testEmbed(mark + RULE)), TEST_MODEL],
      );
      await db.query(
        `UPDATE public.products SET description = $2, description_embedding = $3::vector, description_embedding_model = $4
         WHERE org_id = $1 AND product_id = (SELECT min(product_id) FROM public.products WHERE org_id = $1)`,
        [org, mark + DESCRIPTION, toVectorLiteral(testEmbed(mark + DESCRIPTION)), TEST_MODEL],
      );
      await db.query("COMMIT");
    }
  });
});

/**
 * Runs `query` both ways for Bob and returns both answers. Both transactions
 * roll back, so createOrder leaves nothing behind.
 */
async function bothWays<T>(query: (db: Db, orgId: string) => Promise<T>) {
  const underRls = await asConnector(bobOrg, (db) => query(db, bobOrg));
  const bypassing = await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await query(db, bobOrg);
    } finally {
      await db.query("ROLLBACK");
    }
  });
  return { underRls, bypassing };
}

/**
 * The check itself: the same answer without row-level security, and nothing of
 * Alice's. `echoesInput` is for a call given one of Alice's names, whose answer
 * quotes it back ("no customer X was found"), so only the comparison applies.
 */
async function expectFiltersByOrg<T>(
  label: string,
  query: (db: Db, orgId: string) => Promise<T>,
  echoesInput = false,
) {
  const { underRls, bypassing } = await bothWays(query);
  if (!echoesInput) {
    expect(showsAlice(JSON.stringify(bypassing)), `${label} shows Alice's rows without row-level security`).toBe(false);
  }
  expect(bypassing, `${label} answers differently without row-level security`).toEqual(underRls);
}

/**
 * createOrder's result carries the new order's database id. It comes from a
 * sequence, and a rolled-back insert still uses up a number, so the second of
 * the two runs always gets a higher id. The id says nothing about row-level
 * security, so it is left out of the comparison; the order number stays in.
 */
const withoutOrderId = async (result: Promise<CreateOrderOutcome>) => {
  const outcome = await result;
  if (!outcome.ok) return outcome;
  // The event IDs are built from the order's ID, so they go too.
  const { orderId: _orderId, eventIds: _eventIds, ...rest } = outcome;
  return rest;
};

describe("the query check itself", () => {
  it("really bypasses row-level security as the owner", async () => {
    // Without this, every check below could pass for the wrong reason.
    const companies = await withOwnerDb(async (db) =>
      (await db.query<{ n: number }>(`SELECT count(DISTINCT org_id)::int AS n FROM public.orders`)).rows[0]!.n,
    );
    expect(companies).toBeGreaterThan(2);
  });
});

describe("every business query filters by org_id itself", () => {
  it.each(QUESTION_NAMES)("answer_business_question: %s, both designs", async (name) => {
    await expectFiltersByOrg(`${name} (normalized)`, (db, org) => runQuestion(db, name, "normalized", org, null, 25));
    await expectFiltersByOrg(`${name} (normalized, 2025)`, (db, org) => runQuestion(db, name, "normalized", org, 2025, 25));
    if (QUESTIONS[name].flat) {
      await expectFiltersByOrg(`${name} (flat)`, (db, org) => runQuestion(db, name, "flat", org, null, 60));
    }
  });

  const none: OrderFilters = { from: null, to: null, customer: null, product: null };
  it.each([
    ["no filters", none],
    ["a date range", { ...none, from: "2025-06-01", to: "2025-06-30" }],
    ["a customer", { ...none, customer: "traders" }],
    ["a product", { ...none, product: "drill" }],
    ["Alice's customer", { ...none, customer: ALICE_CUSTOMER }],
    ["Alice's product", { ...none, product: ALICE_PRODUCT }],
  ] as const)("list_orders: %s, and the next page", async (_label, filters) => {
    await expectFiltersByOrg("list_orders", async (db, org) => {
      const owner = { orgId: org, userId: "query-check" };
      const first = await listOrders(db, owner, filters, 20, null);
      const cursor = first.nextCursor ? decodeCursor(first.nextCursor, owner) : null;
      const second = cursor ? await listOrders(db, owner, filters, 20, cursor) : null;
      return { first, second };
    });
  });

  it.each(SUMMARY_GROUPS)("get_sales_summary: by %s", async (group) => {
    await expectFiltersByOrg(`summary by ${group}`, (db, org) => salesSummary(db, org, group, null, null, 25));
    await expectFiltersByOrg(`summary by ${group}, June`, (db, org) => salesSummary(db, org, group, "2025-06-01", "2025-06-30", 25));
  });

  it("compare_designs: the spreadsheet count and the anomalies", async () => {
    await expectFiltersByOrg("flatRowCount", flatRowCount);
    await expectFiltersByOrg("findAnomalies", findAnomalies);
  });

  it("get_company_settings and update_company_settings", async () => {
    await expectFiltersByOrg("readSettings", readSettings);
    // The update, with row-level security out of the way: only Bob's row may
    // change. (Both companies start on USD; the transaction rolls back.)
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        const updated = await updateSettings(db, bobOrg, "query-check", { currency: "PKR", sales_threshold: 123.45 });
        expect(updated).toMatchObject({ currency: "PKR", sales_threshold: 123.45 });
        const { rows } = await db.query<{ org_id: string }>(
          `SELECT org_id FROM public.company_settings WHERE org_id = ANY($1) AND currency = 'PKR'`,
          [[aliceOrg, bobOrg]],
        );
        expect(rows.map((r) => r.org_id)).toEqual([bobOrg]);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });

  it("readPlaybook and upsertPlaybook (the company-playbook skill)", async () => {
    // Plant one playbook each, Alice's marked, as the owner with the company set.
    await withOwnerDb(async (db) => {
      for (const [org, mark] of [[aliceOrg, `${ALICE_MARKER} `], [bobOrg, ""]] as const) {
        await db.query("BEGIN");
        await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [org]);
        await db.query(
          `INSERT INTO public.company_playbook (org_id, monthly_revenue_target, product_terms, signoff_steps, updated_by)
           VALUES ($1, 5000, $2, ARRAY['Finance signs off'], 'query-check')`,
          [org, `${mark}Net 30`],
        );
        await db.query("COMMIT");
      }
    });
    // updated_at is the planting time and differs per row, so compare the values that matter.
    const values = async (db: Db, org: string) => {
      const p = await readPlaybook(db, org);
      return p && { target: p.monthly_revenue_target, terms: p.product_terms, steps: p.signoff_steps };
    };
    await expectFiltersByOrg("readPlaybook", values);
    // A positive control: it finds Bob's own row, or the comparison proves nothing.
    expect(await asConnector(bobOrg, (db) => values(db, bobOrg))).toEqual({ target: 5000, terms: "Net 30", steps: ["Finance signs off"] });

    // The upsert, with row-level security out of the way: only Bob's row changes.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        const saved = await upsertPlaybook(db, bobOrg, "query-check", { monthly_revenue_target: 9999 });
        expect(saved).toMatchObject({ monthly_revenue_target: 9999, product_terms: "Net 30" });
        const { rows } = await db.query<{ org_id: string }>(
          `SELECT org_id FROM public.company_playbook WHERE org_id = ANY($1) AND monthly_revenue_target = 9999`,
          [[aliceOrg, bobOrg]],
        );
        expect(rows.map((r) => r.org_id)).toEqual([bobOrg]);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });

  it("describe_schema: the tables and their row counts", async () => {
    await expectFiltersByOrg("describeTables", describeTables);
  });

  it("create_order: the lookups and the next order number", async () => {
    const items = [{ product: "Cordless Drill 18V", quantity: 1 }];
    // Bob's own order: the same number both ways, or the numbering read another company's orders.
    await expectFiltersByOrg("createOrder", (db, org) =>
      withoutOrderId(createOrder(db, byFor(org), { customer: "accounts@alnoortraders.example", items, orderDate: "2025-12-31" })),
    );
    // Alice's names: "not found" both ways, or a lookup crossed companies.
    await expectFiltersByOrg("createOrder (Alice's customer)", (db, org) =>
      createOrder(db, byFor(org), { customer: ALICE_CUSTOMER, items, orderDate: "2025-12-31" }),
      true,
    );
    await expectFiltersByOrg(
      "createOrder (Alice's product)",
      (db, org) =>
        createOrder(db, byFor(org), {
          customer: "accounts@alnoortraders.example",
          items: [{ product: ALICE_PRODUCT.toLowerCase(), quantity: 1 }],
          orderDate: "2025-12-31",
        }),
      true,
    );
  });
});

describe("the search queries filter by org_id themselves", () => {
  const question = testEmbed(RULE);

  it("nearestPassages and nearestProducts", async () => {
    await expectFiltersByOrg("nearestPassages", (db, org) => nearestPassages(db, org, question, TEST_MODEL, 10));
    await expectFiltersByOrg("nearestProducts", (db, org) => nearestProducts(db, org, testEmbed(DESCRIPTION), TEST_MODEL, 10));
    // Both must find Bob's own row, or the comparison above proves nothing.
    expect(await asConnector(bobOrg, (db) => nearestPassages(db, bobOrg, question, TEST_MODEL, 10))).toHaveLength(1);
    expect(await asConnector(bobOrg, (db) => nearestProducts(db, bobOrg, testEmbed(DESCRIPTION), TEST_MODEL, 10))).toHaveLength(1);
  });

  it("replacePolicyDocument changes only Bob's document", async () => {
    const passages = [{ line: 3, content: "New rule", vector: testEmbed("New rule") }];
    // Same count of replaced passages both ways: a missing filter would also delete Alice's.
    await expectFiltersByOrg("replacePolicyDocument", (db, org) =>
      replacePolicyDocument(db, org, "discounts", "Discounts", passages, TEST_MODEL),
    );
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        await replacePolicyDocument(db, bobOrg, "discounts", "Discounts", passages, TEST_MODEL);
        const { rows } = await db.query<{ org_id: string; content: string }>(
          `SELECT org_id, content FROM public.policy_passages WHERE org_id = ANY($1) ORDER BY org_id`,
          [[aliceOrg, bobOrg]],
        );
        expect(rows.find((r) => r.org_id === aliceOrg)?.content).toContain(ALICE_MARKER);
        expect(rows.find((r) => r.org_id === bobOrg)?.content).toBe("New rule");
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });
});

describe("the event queries filter by org_id themselves", () => {
  const month = "2025-06";
  const old = new Date(Date.now() - 50 * 24 * 60 * 60_000);

  beforeAll(async () => {
    // The same event ID in both companies, so a missing filter would read, mark or delete the wrong one.
    await withOwnerDb(async (db) => {
      for (const org of [aliceOrg, bobOrg]) {
        const name = org === aliceOrg ? ALICE_CUSTOMER : "Bob's customer";
        await insertEvent(db, byFor(org), { eventId: "evt_order_1", name: "order.created", data: { total: 5, customer_name: name }, occurredAt: old });
      }
      await insertEvent(db, byFor(aliceOrg), {
        eventId: "evt_target_1", name: "sales.threshold_reached", data: { month, total: 9, threshold: 9 }, occurredAt: old,
      });
      await db.query(`INSERT INTO public.company_playbook (org_id, monthly_revenue_target, updated_by) VALUES ($1, 9, 'x')
         ON CONFLICT (org_id) DO UPDATE SET monthly_revenue_target = 9`, [aliceOrg]);
    });
  });

  it("reads", async () => {
    await expectFiltersByOrg("monthAgainstTarget", (db, org) => monthAgainstTarget(db, org, month));
    await expectFiltersByOrg("findEvent", (db, org) => findEvent(db, org, "evt_order_1"));
    await expectFiltersByOrg("findEvent (Alice's)", (db, org) => findEvent(db, org, "evt_target_1"));
    await expectFiltersByOrg("latestSeq", (db, org) => latestSeq(db, org));
    await expectFiltersByOrg("eventsAfter", (db, org) =>
      eventsAfter(db, org, { name: "order.created", afterSeq: 0, since: new Date(0), minTotal: null, limit: 10 }),
    );
    // As if it were the day the planted events happened, so they aren't too old to show.
    for (const name of [null, "order.created", "sales.threshold_reached"] as const) {
      await expectFiltersByOrg(`recentEvents (${name})`, (db, org) => recentEvents(db, org, { name, now: old, limit: 20 }));
    }
    expect(await asConnector(bobOrg, (db) => recentEvents(db, bobOrg, { name: null, now: old, limit: 20 }))).toHaveLength(1);
    await expectFiltersByOrg("unpublishedEvents", (db, org) => unpublishedEvents(db, org, new Date(), 10));
    expect(await asConnector(bobOrg, (db) => findEvent(db, bobOrg, "evt_order_1"))).toMatchObject({ published: false });
  });

  it("writes change only Bob's rows", async () => {
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      try {
        await lockEvents(db, bobOrg);
        await markPublished(db, bobOrg, "evt_order_1");
        expect(await findEvent(db, aliceOrg, "evt_order_1")).toMatchObject({ published: false });
        expect(await deleteOldEvents(db, bobOrg, new Date())).toBe(1);
        expect(await findEvent(db, aliceOrg, "evt_order_1")).not.toBeNull();
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });
});

describe("every query is where this check can run it", () => {
  // Read as text at build time. If a tool ran SQL of its own, this file
  // couldn't import and run it, so tools may only call src/sales/ functions.
  const tools = import.meta.glob("../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
    string,
    string
  >;
  // list_company_members reads Better Auth's member table in D1, not Neon:
  // auth data, outside row-level security, filtered by the token's company.
  // isolation.test.ts covers it.
  const neonTools = Object.entries(tools).filter(([file]) => !file.endsWith("/list-company-members.ts"));

  it("found the tool files", () => {
    expect(neonTools.length).toBeGreaterThanOrEqual(7);
  });

  it.each(neonTools)("%s runs no SQL of its own", (_file, source) => {
    expect(source).not.toMatch(/\.query\s*[<(]/);
    expect(source).not.toMatch(/\b(SELECT|INSERT|UPDATE|DELETE)\b[\s\S]{0,200}\bFROM\b|\bINSERT\s+INTO\b/);
  });
});
