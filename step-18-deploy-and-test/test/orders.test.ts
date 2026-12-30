import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { containsPattern, decodeCursor, encodeCursor, type OrderPage, type SalesSummary } from "../src/sales/orders";
import type { Row } from "../src/sales/questions";
import { withOwnerDb } from "./db";
import { callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// list_orders and get_sales_summary, called through /mcp with a real token.
// The Worker reaches Neon as stockroom_connector inside forTenant, so row-level
// security applies to every call here. The totals are checked against
// answer_business_question, which computes them its own way.

let user: SignedInUser;
let stranger: SignedInUser;

type Result<T> = { isError?: boolean; content: { text: string }[]; structuredContent?: T };
type Answer = { rows: Row[] };
type Summary = SalesSummary & { group_by: string };

async function call<T>(who: SignedInUser, name: string, args: Record<string, unknown>): Promise<Result<T>> {
  return (await callToolAs(who.accessToken, name, args)) as Result<T>;
}
const list = (args: Record<string, unknown>, who = user) => call<OrderPage>(who, "list_orders", args);
const summarize = (args: Record<string, unknown>, who = user) => call<Summary>(who, "get_sales_summary", args);
const ask = (args: Record<string, unknown>) => call<Answer>(user, "answer_business_question", args);

beforeAll(async () => {
  user = await signInWithOAuth("orders@example.com");
  // A second company with no sales at all.
  stranger = await signInWithOAuth("stranger@example.com");
  const seeded = await withOwnerDb(async (db) => copyDemoCompany(db, await orgIdOf(user.userId)));
  expect(seeded).toMatchObject({ copied: true });
});

describe("the cursor and the search pattern", () => {
  it("round-trips a cursor and rejects anything this server didn't make", () => {
    const owner = { orgId: "org-a", userId: "user-a" };
    const cursor = { d: "2025-03-14", id: "42" };
    expect(decodeCursor(encodeCursor(cursor, owner), owner)).toEqual(cursor);
    expect(encodeCursor(cursor, owner)).toMatch(/^[A-Za-z0-9_-]+$/);

    const forged = btoa(JSON.stringify({ d: "2025-03-14", id: "1; DROP TABLE orders", o: "org-a", u: "user-a" }));
    const extra = btoa(JSON.stringify({ d: "2025-03-14", id: "1", o: "org-a", u: "user-a", org: "x" }));
    const ownerless = btoa(JSON.stringify(cursor));
    for (const bad of ["not a cursor", "", forged, extra, ownerless, btoa("[]"), btoa(JSON.stringify({ d: "yesterday", id: "1" }))]) {
      expect(decodeCursor(bad, owner), bad).toBeNull();
    }
  });

  it("refuses a cursor made for another company or another user in the same company", () => {
    const cursor = encodeCursor({ d: "2025-03-14", id: "42" }, { orgId: "org-a", userId: "user-a" });
    expect(decodeCursor(cursor, { orgId: "org-b", userId: "user-a" })).toBeNull();
    expect(decodeCursor(cursor, { orgId: "org-a", userId: "user-b" })).toBeNull();
  });

  it("escapes LIKE wildcards so they match themselves", () => {
    expect(containsPattern("drill")).toBe("%drill%");
    expect(containsPattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });
});

describe("list_orders", () => {
  it("pages through every order exactly once, newest first, and the pages add up to the company's totals", async () => {
    const seen: string[] = [];
    const dates: string[] = [];
    let revenue = 0;
    let cursor: string | undefined;
    let matching: OrderPage["matching"] | undefined;

    for (let pages = 0; pages < 20; pages++) {
      const result = await list({ limit: 50, ...(cursor ? { cursor } : {}) });
      expect(result.isError).toBeFalsy();
      const page = result.structuredContent!;
      expect(page.orders.length).toBeLessThanOrEqual(50);
      matching ??= page.matching;
      expect(page.matching).toEqual(matching); // the same on every page
      for (const order of page.orders) {
        seen.push(order.order_no);
        dates.push(order.order_date);
        revenue += order.total;
      }
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    expect(new Set(seen).size).toBe(seen.length); // no order twice
    expect(seen).toHaveLength(matching!.orders); // and none missing
    expect(dates).toEqual([...dates].sort().reverse());
    expect(revenue).toBeCloseTo(matching!.revenue, 2);

    const overall = (await ask({ question: "average_order_value" })).structuredContent!.rows[0]!;
    expect(matching).toEqual({ orders: overall.orders, revenue: overall.revenue });
  }, 180_000);

  it("filters by date range to the same orders and revenue as that month in monthly_revenue", async () => {
    const result = await list({ from: "2025-03-01", to: "2025-03-31", limit: 5 });
    const page = result.structuredContent!;
    expect(page.orders).toHaveLength(5);
    expect(page.orders.every((o) => o.order_date >= "2025-03-01" && o.order_date <= "2025-03-31")).toBe(true);

    const months = (await ask({ question: "monthly_revenue", year: 2025 })).structuredContent!.rows;
    const march = months.find((m) => m.month === "2025-03")!;
    expect(page.matching).toEqual({ orders: march.orders, revenue: march.revenue });
    expect(result.content[0]!.text).toMatch(/^Orders, 2025-03-01 to 2025-03-31: \d+ match/);
  }, 60_000);

  it("filters by part of a customer's name, ignoring case", async () => {
    const page = (await list({ customer: "AL-NOOR", limit: 50 })).structuredContent!;
    expect(page.orders.length).toBeGreaterThan(0);
    expect(new Set(page.orders.map((o) => o.customer))).toEqual(new Set(["Al-Noor Traders"]));

    const byCustomer = (await summarize({ group_by: "customer", limit: 25 })).structuredContent!.rows;
    expect(page.matching.orders).toBe(byCustomer.find((r) => r.customer === "Al-Noor Traders")!.orders);
  }, 60_000);

  it("filters by product to the orders that contain it", async () => {
    const page = (await list({ product: "cordless drill 18v", limit: 1 })).structuredContent!;
    const byProduct = (await summarize({ group_by: "product", limit: 25 })).structuredContent!.rows;
    expect(page.matching.orders).toBe(byProduct.find((r) => r.product === "Cordless Drill 18V")!.orders);
    expect(page.nextCursor).not.toBeNull();
  }, 60_000);

  it("treats % and _ as plain text, not wildcards", async () => {
    for (const args of [{ customer: "%" }, { product: "_" }]) {
      const page = (await list(args)).structuredContent!;
      expect(page.matching, JSON.stringify(args)).toEqual({ orders: 0, revenue: 0 });
      expect(page.orders).toEqual([]);
    }
  }, 60_000);

  it("gives recoverable errors for a bad cursor and a backwards date range", async () => {
    const badCursor = await list({ cursor: "not-a-cursor" });
    expect(badCursor.isError).toBe(true);
    expect(badCursor.content[0]!.text).toMatch(/without it to start from the first page/);

    const backwards = await list({ from: "2025-06-01", to: "2025-01-01" });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0]!.text).toMatch(/Swap them/);
  });
});

describe("get_sales_summary", () => {
  it("by month gives the same rows as monthly_revenue, and totals that add up", async () => {
    const result = await summarize({ group_by: "month", from: "2025-01-01", to: "2025-12-31" });
    const summary = result.structuredContent!;
    const months = (await ask({ question: "monthly_revenue", year: 2025 })).structuredContent!.rows;

    expect(summary.rows).toEqual(months);
    expect(summary).toMatchObject({ groups: 12, truncated: false });
    expect(summary.totals.revenue).toBeCloseTo(110438.4, 2);
    expect(summary.totals.units).toBe(months.reduce((sum, m) => sum + (m.units as number), 0));
  }, 60_000);

  it("by month with a small limit shows the latest months, oldest first", async () => {
    const summary = (await summarize({ group_by: "month", limit: 3 })).structuredContent!;
    expect(summary.rows.map((r) => r.month)).toEqual(["2025-10", "2025-11", "2025-12"]);
    expect(summary.truncated).toBe(true);
    // Totals cover the whole period, not just the rows shown.
    expect(summary.totals.revenue).toBeCloseTo(110438.4, 2);
  });

  it("by product and by customer ranks the same way as top_products and top_customers", async () => {
    const products = (await summarize({ group_by: "product", limit: 5 })).structuredContent!;
    const top = (await ask({ question: "top_products", limit: 5 })).structuredContent!.rows;
    expect(products.rows.map(({ product, units, revenue }) => ({ product, units, revenue }))).toEqual(
      top.map(({ product, units, revenue }) => ({ product, units, revenue })),
    );
    expect(products.truncated).toBe(true);
    expect(products.groups).toBeGreaterThan(5);

    const customers = (await summarize({ group_by: "customer", limit: 5 })).structuredContent!;
    const best = (await ask({ question: "top_customers", limit: 5 })).structuredContent!.rows;
    expect(customers.rows.map(({ customer, orders, revenue }) => ({ customer, orders, revenue }))).toEqual(
      best.map(({ customer, orders, revenue }) => ({ customer, orders, revenue })),
    );
  }, 90_000);

  it("refuses a group it doesn't offer", async () => {
    const result = await callToolAs(user.accessToken, "get_sales_summary", { group_by: "region" }).catch(() => ({ isError: true }));
    expect(result.isError).toBe(true);
  });
});

describe("another company", () => {
  it("is refused this company's cursor, worded like a broken one, and sees none of these orders", async () => {
    const mine = (await list({ limit: 1 })).structuredContent!;
    expect(mine.nextCursor).not.toBeNull();

    const theirs = await list({ cursor: mine.nextCursor! }, stranger);
    const broken = await list({ cursor: "not-a-cursor" }, stranger);
    expect(theirs.isError).toBe(true);
    expect(theirs.structuredContent).toBeUndefined();
    expect(theirs.content[0]!.text).toBe(broken.content[0]!.text);

    const own = (await list({}, stranger)).structuredContent!;
    expect(own).toEqual({ orders: [], nextCursor: null, matching: { orders: 0, revenue: 0 }, untrusted_text_notice: expect.any(String) });

    for (const group_by of ["month", "product", "customer"]) {
      const summary = (await summarize({ group_by }, stranger)).structuredContent!;
      expect(summary, group_by).toMatchObject({ rows: [], groups: 0, truncated: false, totals: { orders: 0, units: 0, revenue: 0 } });
    }
  }, 90_000);
});
