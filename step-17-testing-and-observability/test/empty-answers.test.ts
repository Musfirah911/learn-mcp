import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { withOwnerDb } from "./db";
import { callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// What answer_business_question says when a question has nothing to list. An empty list is often a
// real answer ("everything sold"), so "no sales yet" is kept for a company that has none.

let selling: SignedInUser; // demo sales, then changed so that every product has sold, at one price
let empty: SignedInUser; // its own company, no sales at all

const say = async (who: SignedInUser, question: string, year?: number) => {
  const result = (await callToolAs(who.accessToken, "answer_business_question", { question, ...(year ? { year } : {}) })) as {
    isError?: boolean;
    content: { text: string }[];
  };
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.content[0]!.text;
};

beforeAll(async () => {
  selling = await signInWithOAuth("empty-selling@example.com");
  empty = await signInWithOAuth("empty-none@example.com");
  const orgId = await orgIdOf(selling.userId);
  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true });
    await db.query(
      `DELETE FROM public.products p WHERE p.org_id = $1
         AND NOT EXISTS (SELECT 1 FROM public.order_items i WHERE i.org_id = p.org_id AND i.product_id = p.product_id)`,
      [orgId],
    );
    await db.query(`UPDATE public.order_items SET unit_price = 1 WHERE org_id = $1`, [orgId]);
  });
});

describe("a company with sales and nothing to list", () => {
  it("gives good news when every product sold", async () => {
    expect(await say(selling, "products_never_sold", 2025)).toBe("Good news: every product sold at least once in 2025.");
    expect(await say(selling, "products_never_sold")).toBe("Good news: every product sold at least once.");
  });

  it("says no price changed, not that there are no sales", async () => {
    expect(await say(selling, "price_changes", 2025)).toBe("No product was sold at more than one price in 2025.");
    expect(await say(selling, "price_changes")).toBe("No product was sold at more than one price.");
  });

  it("names the year when that year has no sales", async () => {
    for (const question of ["monthly_revenue", "price_changes", "average_order_value"]) {
      const text = await say(selling, question, 2024);
      expect(text, question).toContain("no sales in 2024");
      expect(text, question).not.toContain("recorded yet");
    }
  });
});

describe("a company with no sales", () => {
  it("says so, whatever the question and year", async () => {
    for (const question of ["monthly_revenue", "price_changes", "average_order_value", "products_never_sold"]) {
      for (const year of [undefined, 2025]) {
        expect(await say(empty, question, year), `${question} ${year}`).toContain("Your company has no sales recorded yet.");
      }
    }
  }, 120_000);
});
