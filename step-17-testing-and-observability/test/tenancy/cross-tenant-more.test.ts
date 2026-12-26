import { env } from "cloudflare:workers";
import { type WorkflowIntrospector, introspectWorkflow } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../../db/seed";
import { withOwnerDb } from "../db";
import { type ToolResult, callToolAs, orgIdOf } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";

// Two tools that tenancy/cross-tenant.test.ts doesn't aim at another company: submit_draft and
// generate_sales_report (test/tenancy/tool-coverage.test.ts keeps the list). Company A has the demo sales
// and one customer and product nobody else has. Company B has nothing.

const testEnv = env as unknown as Env;
const MARK = "ZZ-ONLY-A";
const CUSTOMER_EMAIL = "buyer@zz-only-a.example";
const PRODUCT = `${MARK} Gadget`;

let a: SignedInUser;
let b: SignedInUser;
let aOrg: string;
let bOrg: string;

const text = (result: ToolResult) => result.content[0]?.text ?? "";

/** Orders and reports each company holds, read as the owner and filtered by company, so nothing is hidden. */
const counts = () =>
  withOwnerDb(async (db) => {
    const one = async (table: "orders" | "sales_reports", org: string) =>
      (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`, [org])).rows[0]!.n;
    return {
      aOrders: await one("orders", aOrg),
      bOrders: await one("orders", bOrg),
      aReports: await one("sales_reports", aOrg),
      bReports: await one("sales_reports", bOrg),
    };
  });

beforeAll(async () => {
  a = await signInWithOAuth("more-a@example.com");
  b = await signInWithOAuth("more-b@example.com");
  aOrg = await orgIdOf(a.userId);
  bOrg = await orgIdOf(b.userId);
  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, aOrg)).toMatchObject({ copied: true });
    await db.query("BEGIN");
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [aOrg]);
    const category = await db.query<{ id: string }>(
      `INSERT INTO public.categories (org_id, name) VALUES ($1, $2) RETURNING category_id::text AS id`,
      [aOrg, `${MARK} Machines`],
    );
    await db.query(
      `INSERT INTO public.products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 5000)`,
      [aOrg, category.rows[0]!.id, PRODUCT],
    );
    await db.query(`INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Hunza')`, [
      aOrg,
      `${MARK} Traders`,
      CUSTOMER_EMAIL,
    ]);
    await db.query("COMMIT");
  });
}, 120_000);

describe("submit_draft, aimed at another company", () => {
  const draftFor = (user: SignedInUser) =>
    callToolAs(user.accessToken, "add_to_draft", { customer: CUSTOMER_EMAIL, product: PRODUCT, quantity: 1 });

  it("submit_draft can't turn a draft naming B's customer into an order", async () => {
    // B drafts an order for A's customer and product, by name, and submits it.
    expect((await draftFor(b)).isError).toBeFalsy();
    const before = await counts();
    const refused = await callToolAs(b.accessToken, "submit_draft", {});
    expect(refused.isError, text(refused)).toBe(true);
    expect(text(refused)).toMatch(/no customer .* was found/);
    expect(await counts()).toEqual(before);
    await callToolAs(b.accessToken, "clear_draft", {});

    // Positive control: the same draft, submitted in the company that has the customer, does make an order.
    expect((await draftFor(a)).isError).toBeFalsy();
    // And B submitting while A's draft is waiting sends nothing of A's.
    const nothing = await callToolAs(b.accessToken, "submit_draft", {});
    expect(nothing.isError).toBe(true);
    expect(JSON.stringify(nothing)).not.toContain(MARK);
    expect(await counts()).toEqual(before);

    const saved = await callToolAs(a.accessToken, "submit_draft", {});
    expect(saved.isError, text(saved)).toBeFalsy();
    expect(await counts()).toEqual({ ...before, aOrders: before.aOrders + 1 });
  });
});

describe("generate_sales_report, asked for by another company", () => {
  let introspector: WorkflowIntrospector | undefined;

  it("generate_sales_report gives B nothing of A's sales", async () => {
    introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
    try {
      const before = await counts();
      // The demo sales are in 2025, and all of them are A's.
      const result = await callToolAs(b.accessToken, "generate_sales_report", { from_year: 2025 });
      expect(result.isError, text(result)).toBe(true);
      expect(text(result)).toMatch(/no orders in 2025/);
      expect(JSON.stringify(result)).not.toContain(MARK);
      expect(await counts()).toEqual(before);
      expect(await introspector.get()).toHaveLength(0);
    } finally {
      await introspector.dispose();
    }
  });
});
