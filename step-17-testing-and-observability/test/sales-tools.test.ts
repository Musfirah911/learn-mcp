import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { COMPARABLE_QUESTIONS, QUESTIONS, QUESTION_NAMES, type Row } from "../src/sales/questions";
import { diffRows } from "../src/tools/compare-designs";
import { withOwnerDb } from "./db";
import { callToolAs, orgIdOf, rpcReply } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The three read-only sales tools, called through /mcp with a real token,
// against this run's own Neon database. The user's company gets a copy of the
// demo sales (both designs), exactly as `npm run neon:seed` would make.

let user: SignedInUser;

type Structured<T> = { isError?: boolean; content: { text: string }[]; structuredContent?: T };
type Answer = { rows: Row[]; truncated: boolean; columns: string[] };

async function ask<T = Answer>(name: string, args: Record<string, unknown> = {}): Promise<Structured<T>> {
  return (await callToolAs(user.accessToken, name, args)) as Structured<T>;
}

beforeAll(async () => {
  user = await signInWithOAuth("sales@example.com");
  const seeded = await withOwnerDb(async (db) => copyDemoCompany(db, await orgIdOf(user.userId)));
  expect(seeded).toMatchObject({ copied: true });
});

describe("the tool list", () => {
  type ListedTool = { name: string; inputSchema: { properties?: Record<string, unknown> }; annotations?: { readOnlyHint?: boolean } };

  it("offers the five sales tools as read-only, with no input that could carry SQL or a company", async () => {
    const { result } = await rpcReply<{ tools: ListedTool[] }>("tools/list", {}, undefined, user.accessToken);
    const tools = new Map(result?.tools.map((t) => [t.name, t]));

    const expectedInputs = {
      describe_schema: [],
      answer_business_question: ["limit", "question", "year"],
      compare_designs: ["question", "year"],
      list_orders: ["cursor", "customer", "from", "limit", "product", "to"],
      get_sales_summary: ["from", "group_by", "limit", "to"],
    };
    for (const [name, inputs] of Object.entries(expectedInputs)) {
      const tool = tools.get(name);
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      expect(Object.keys(tool?.inputSchema.properties ?? {}).sort(), name).toEqual(inputs);
    }

    // The one write: no field for a company, a customer id or a price. confirmation_token is the server's own
    // confirmation (src/confirm/gate.ts), not data.
    const create = tools.get("create_order");
    expect(create?.annotations?.readOnlyHint).toBe(false);
    expect(Object.keys(create?.inputSchema.properties ?? {}).sort()).toEqual(["confirmation_token", "customer", "items", "order_date"]);
  });

  it("lists exactly the questions that have a flat version as comparable", () => {
    expect([...COMPARABLE_QUESTIONS]).toEqual(QUESTION_NAMES.filter((name) => QUESTIONS[name].flat));
  });
});

describe("answer_business_question", () => {
  it("answers monthly_revenue with twelve months adding up to the year's revenue", async () => {
    const result = await ask("answer_business_question", { question: "monthly_revenue", year: 2025 });
    expect(result.isError).toBeFalsy();
    const rows = result.structuredContent!.rows;
    expect(rows.map((r) => r.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`));
    const total = rows.reduce((sum, r) => sum + (r.revenue as number), 0);
    expect(total).toBeCloseTo(110438.4, 2);
  });

  // Opens a new Neon connection per call; from far away each one takes a few
  // seconds, so this test gets more than the default 30.
  it("runs every one of the ten questions without an error", async () => {
    for (const question of QUESTION_NAMES) {
      const result = await ask("answer_business_question", { question });
      expect(result.isError, question).toBeFalsy();
      expect(result.structuredContent?.columns, question).toEqual(QUESTIONS[question].columns);
    }
  }, 120_000);

  it("honours the limit on a ranking and says when there were more", async () => {
    const result = await ask("answer_business_question", { question: "top_products", limit: 3 });
    expect(result.structuredContent!.rows).toHaveLength(3);
    expect(result.structuredContent!.truncated).toBe(true);
  });

  it("finds the two price rises, with what each order paid kept separate from today's price", async () => {
    const result = await ask("answer_business_question", { question: "price_changes", year: 2025 });
    expect(result.structuredContent!.rows).toEqual([
      expect.objectContaining({ product: "Cordless Drill 18V", lowest_price_paid: 89, highest_price_paid: 94, list_price: 94 }),
      expect.objectContaining({ product: "Interior Emulsion 4 L (White)", lowest_price_paid: 28, highest_price_paid: 29.5 }),
    ]);
  });

  it("filters by year with a parameter, so a year with no sales is empty", async () => {
    const result = await ask("answer_business_question", { question: "monthly_revenue", year: 2024 });
    expect(result.structuredContent!.rows).toEqual([]);
    const unsold = await ask("answer_business_question", { question: "products_never_sold", year: 2026 });
    expect(unsold.structuredContent!.rows).toHaveLength(16);
  });

  it("refuses a question that isn't one of the ten", async () => {
    const { result, error } = await rpcReply<{ isError?: boolean }>(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "SELECT * FROM customers" } },
      "answer_business_question",
      user.accessToken,
    );
    // Either a JSON-RPC invalid-params error or an isError result: never an answer.
    expect(error !== undefined || result?.isError === true).toBe(true);
  });
});

describe("describe_schema", () => {
  type Schema = {
    tables: { name: string; design: string; rows: number; columns: { name: string }[]; keys: { kind: string; definition: string }[] }[];
  };

  it("describes the six tables with their columns, keys and this company's row counts", async () => {
    const result = await ask<Schema>("describe_schema");
    expect(result.isError).toBeFalsy();
    const tables = result.structuredContent!.tables;
    expect(tables.map((t) => [t.name, t.rows])).toEqual([
      ["public.customers", 12],
      ["public.categories", 6],
      ["public.products", 16],
      ["public.orders", 305],
      ["public.order_items", 698],
      ["staging.flat_sales", 692],
    ]);

    const items = tables.find((t) => t.name === "public.order_items")!;
    expect(items.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "product_id", "quantity", "unit_price"]);
    expect(items.keys[0]).toEqual({ kind: "primary key", definition: "PRIMARY KEY (org_id, order_id, product_id)" });
    expect(items.keys.filter((k) => k.kind === "foreign key")).toHaveLength(2);
    expect(tables.find((t) => t.name === "staging.flat_sales")?.keys).toEqual([
      { kind: "primary key", definition: "PRIMARY KEY (org_id, row_no)" },
    ]);
  });
});

describe("compare_designs", () => {
  type Comparison = {
    differences: { key: string; normalized: Row | null; flat: Row | null; changed: string[] }[];
    anomalies: { kind: string; examples: string[] }[];
  };

  it("shows Al-Noor Traders counted in two cities by the spreadsheet, and why", async () => {
    const result = await ask<Comparison>("compare_designs", { question: "customers_by_city", year: 2025 });
    expect(result.isError).toBeFalsy();
    const { differences, anomalies } = result.structuredContent!;

    const karachi = differences.find((d) => d.key === "Karachi");
    expect(karachi?.changed).toContain("customers");
    expect(karachi?.flat?.names).toContain("Al-Noor Traders");
    expect(karachi?.normalized?.names).not.toContain("Al-Noor Traders");

    const update = anomalies.find((a) => a.kind === "update");
    // Values typed by outsiders are quoted in the examples (SECURITY.md R3).
    expect(update?.examples).toEqual([expect.stringMatching(/^"Al-Noor Traders" appears in "Hyderabad and Karachi"/)]);
    expect(anomalies.map((a) => a.kind)).toEqual(["update", "first_normal_form", "delete", "insert"]);
  });

  it("shows multi-product cells as products of their own in the spreadsheet", async () => {
    const result = await ask<Comparison>("compare_designs", { question: "top_products" });
    const flatOnly = result.structuredContent!.differences.filter((d) => d.normalized === null);
    expect(flatOnly.map((d) => d.key)).toContain("Claw Hammer 16 oz; Tape Measure 5 m");
    const del = result.structuredContent!.anomalies.find((a) => a.kind === "delete");
    expect(del?.examples).toContain('"Aluminium Ladder 6-step" exists only through "SO-2025-0301", and so does its category "Access Equipment"');
  });

  it("agrees with itself on revenue: both designs give the same monthly totals", async () => {
    const result = await ask<Comparison>("compare_designs", { question: "monthly_revenue", year: 2025 });
    // Only December differs, and only in units: the multi-product cells have no quantity.
    expect(result.structuredContent!.differences).toEqual([
      expect.objectContaining({ key: "2025-12", changed: ["units"] }),
    ]);
  });
});

describe("diffRows", () => {
  it("reports changed values and rows found on one side only", () => {
    const diff = diffRows(
      ["city", "customers"],
      ["city"],
      [{ city: "Lahore", customers: 2 }, { city: "Karachi", customers: 2 }],
      [{ city: "Lahore", customers: 2 }, { city: "Karachi", customers: 3 }, { city: "Quetta", customers: 1 }],
    );
    expect(diff).toEqual([
      { key: "Karachi", normalized: { city: "Karachi", customers: 2 }, flat: { city: "Karachi", customers: 3 }, changed: ["customers"] },
      { key: "Quetta", normalized: null, flat: { city: "Quetta", customers: 1 }, changed: [] },
    ]);
  });
});
