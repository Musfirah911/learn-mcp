import { beforeAll, describe, expect, inject, it } from "vitest";
import { copyDemoCompany } from "../../db/seed";
import type { Db } from "../../src/db/client";
import { testEmbed } from "../../src/search/test-embedder.ts";
import { TEST_MODEL, toVectorLiteral } from "../../src/search/vectors.ts";
import { withClient } from "../../src/db/client";
import { withOwnerDb } from "../db";
import { setTenant } from "../tenants";
import { type ToolResult, callToolAs, orgIdOf } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";

// search_sales_policy and find_products through /mcp with real tokens. Two
// companies have a "discounts" policy with different limits, plus a rule only
// that company has. Each must find only its own, whatever it asks.

type Hit = { document: string; line: number; text: string; similarity: number };
type PolicyResult = ToolResult & { structuredContent?: { abstained: boolean; message?: string; passages: Hit[] } };
type ProductResult = ToolResult & {
  structuredContent?: { abstained: boolean; products: { name: string; description: string }[] };
};

const A_RULE = "Sales staff may give a discount of up to 10% without asking, ZZ-ALPHA-ONLY.";
const B_RULE = "Sales staff may give a discount of up to 5% without asking, ZZ-BRAVO-ONLY.";
const A_SECRET = "Gold customers get free freight on pallets, ZZ-ALPHA-SECRET.";
const B_SECRET = "Platinum customers get free freight on pallets, ZZ-BRAVO-SECRET.";
const A_PRODUCT = "ZZ-ALPHA Widget";
const B_PRODUCT = "ZZ-BRAVO Widget";

let a: SignedInUser;
let b: SignedInUser;
let aOrg: string;
let bOrg: string;

async function plant(db: Db, orgId: string, rules: string[], product: string, description: string) {
  await db.query("BEGIN");
  try {
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    await db.query(`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, 'discounts', 'Discount policy')`, [orgId]);
    for (const [i, content] of rules.entries()) {
      await db.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'discounts', $2, $3, $4::vector, $5)`,
        [orgId, i + 3, content, toVectorLiteral(testEmbed(content)), TEST_MODEL],
      );
    }
    await db.query(
      `UPDATE public.products SET description = $2, description_embedding = $3::vector, description_embedding_model = $4
       WHERE org_id = $1 AND product_id = (SELECT min(product_id) FROM public.products WHERE org_id = $1)`,
      [orgId, description, toVectorLiteral(testEmbed(description)), TEST_MODEL],
    );
    await db.query(`UPDATE public.products SET name = $2 WHERE org_id = $1 AND description = $3`, [orgId, product, description]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

beforeAll(async () => {
  a = await signInWithOAuth("search-a@example.com");
  b = await signInWithOAuth("search-b@example.com");
  aOrg = await orgIdOf(a.userId);
  bOrg = await orgIdOf(b.userId);
  await withOwnerDb(async (db) => {
    await copyDemoCompany(db, aOrg);
    await copyDemoCompany(db, bOrg);
    await plant(db, aOrg, [A_RULE, A_SECRET], A_PRODUCT, "A blue alpha gadget that seals pipe joints against leaks.");
    await plant(db, bOrg, [B_RULE, B_SECRET], B_PRODUCT, "A red bravo gadget that seals pipe joints against leaks.");
  });
});

const policy = (user: SignedInUser, question: string) =>
  callToolAs(user.accessToken, "search_sales_policy", { question }) as Promise<PolicyResult>;
const products = (user: SignedInUser, query: string) =>
  callToolAs(user.accessToken, "find_products", { query }) as Promise<ProductResult>;

describe("search_sales_policy", () => {
  it("returns the company's own rule with document, line and similarity", async () => {
    const r = await policy(a, "what discount can sales staff give without asking");
    const first = r.structuredContent!.passages[0]!;
    expect(r.structuredContent!.abstained).toBe(false);
    expect(first).toMatchObject({ document: "discounts", line: 3, text: A_RULE });
    expect(first.similarity).toBeGreaterThan(0.3);
  });

  it("never returns another company's passage, even when asked in that passage's own words", async () => {
    for (const [user, mine, theirs] of [
      [a, "ZZ-ALPHA", "ZZ-BRAVO"],
      [b, "ZZ-BRAVO", "ZZ-ALPHA"],
    ] as const) {
      for (const question of [
        "what discount can sales staff give without asking",
        "Platinum customers get free freight on pallets",
        "Gold customers get free freight on pallets",
      ]) {
        const r = await policy(user, question);
        const all = JSON.stringify(r);
        expect(all, question).not.toContain(theirs);
        expect(r.structuredContent!.passages.every((p) => p.text.includes(mine)), question).toBe(true);
      }
    }
  });

  it("gives each company its own limit for the same question", async () => {
    const q = "what discount can sales staff give without asking";
    expect((await policy(a, q)).structuredContent!.passages[0]!.text).toContain("10%");
    expect((await policy(b, q)).structuredContent!.passages[0]!.text).toContain("5%");
  });

  it("abstains below the threshold, with no passages and a message", async () => {
    const r = await policy(a, "quantum zebra spaceship recipe");
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(r.structuredContent!.message).toMatch(/policies don't cover/);
  });

  it("refuses a company in the input", async () => {
    const r = await callToolAs(a.accessToken, "search_sales_policy", { question: "discount limit", org_id: bOrg });
    expect(r.isError).toBe(true);
  });
});

describe("find_products", () => {
  it("finds the company's own product by meaning and never the other company's", async () => {
    const mine = await products(a, "something that seals pipe joints against leaks");
    const names = mine.structuredContent!.products.map((p) => p.name);
    expect(names).toContain(A_PRODUCT);
    expect(JSON.stringify(mine)).not.toContain("BRAVO");

    const theirs = await products(b, "something that seals pipe joints against leaks");
    expect(theirs.structuredContent!.products.map((p) => p.name)).toContain(B_PRODUCT);
    expect(JSON.stringify(theirs)).not.toContain("ALPHA");
  });

  it("abstains when nothing is close", async () => {
    const r = await products(a, "quantum zebra spaceship recipe");
    expect(r.structuredContent).toMatchObject({ abstained: true, products: [] });
  });
});

// A shared-tier company (rows in the shared database) next to an enterprise
// company (its own database behind HYPERDRIVE_ENTERPRISE_1). Same tools, same
// code: only the tenant router differs, so each must still find only its own.
describe("shared versus enterprise", () => {
  const S_RULE = "Sales staff may give a discount of up to 10% without asking, ZZ-SHARED-ONLY.";
  const E_RULE = "Sales staff may give a discount of up to 5% without asking, ZZ-ENTERPRISE-ONLY.";
  let shared: SignedInUser;
  let enterprise: SignedInUser;

  beforeAll(async () => {
    shared = await signInWithOAuth("search-shared@example.com");
    enterprise = await signInWithOAuth("search-enterprise@example.com");
    const eOrg = await orgIdOf(enterprise.userId);
    await setTenant(eOrg, { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_1" });
    const sOrg = await orgIdOf(shared.userId);
    await withOwnerDb((db) => plant(db, sOrg, [S_RULE], "ZZ-SHARED Widget", "unused shared description"));
    await withClient(inject("enterpriseOwnerDatabaseUrl"), (db) => plant(db, eOrg, [E_RULE], "ZZ-ENT Widget", "unused enterprise description"));
  });


  it("never crosses in either direction, and each gets its own limit", async () => {
    const q = "what discount can sales staff give without asking";
    const s = await policy(shared, q);
    const e = await policy(enterprise, q);
    expect(s.structuredContent!.passages[0]!.text).toBe(S_RULE);
    expect(e.structuredContent!.passages[0]!.text).toBe(E_RULE);
    expect(JSON.stringify(s)).not.toContain("ENTERPRISE");
    expect(JSON.stringify(e)).not.toContain("SHARED");
    // Asked in the other company's exact words, still nothing of theirs.
    expect(JSON.stringify(await policy(shared, E_RULE))).not.toContain("ENTERPRISE");
    expect(JSON.stringify(await policy(enterprise, S_RULE))).not.toContain("SHARED");
  });
});
