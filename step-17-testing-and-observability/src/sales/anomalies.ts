import type { Db } from "../db/client";
import { quoteValue } from "../tools/untrusted";

/**
 * compare_designs' own queries over the old flat spreadsheet. They live here,
 * not in the tool, so test/query-check.test.ts can run them as a role that
 * bypasses row-level security and prove each one filters by org_id itself.
 */

/** Examples per anomaly. */
export const MAX_EXAMPLES = 5;

export const anomalyKinds = ["update", "first_normal_form", "delete", "insert"] as const;

export type Anomaly = {
  kind: (typeof anomalyKinds)[number];
  explanation: string;
  examples: string[];
};

/** How many spreadsheet rows the company has. `orgId` must come from the verified token. */
export async function flatRowCount(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ rows: number }>(
    `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1`,
    [orgId],
  );
  return rows[0]?.rows ?? 0;
}

/**
 * Looks for the spreadsheet's anomalies in the caller's company's rows, with
 * fixed queries. Each explanation says how the 3NF design avoids it.
 */
export async function findAnomalies(db: Db, orgId: string): Promise<Anomaly[]> {
  const anomalies: Anomaly[] = [];

  // Update anomaly: a customer's city is typed on every row, and a change
  // that missed some rows leaves the customer in two cities at once.
  const cities = await db.query<{ customer: string; cities: string; rows: number }>(
    `SELECT customer_name AS customer,
            string_agg(DISTINCT customer_city, ' and ' ORDER BY customer_city) AS cities,
            count(*)::int AS rows
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_email, customer_name
     HAVING count(DISTINCT customer_city) > 1
     ORDER BY customer_name
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (cities.rows.length > 0) {
    anomalies.push({
      kind: "update",
      explanation:
        "The spreadsheet repeats each customer's city on every row, so a move must change every row, and a change that missed some left the customer in two cities. The normalized design stores the city once, in customers.",
      examples: cities.rows.map((r) => `${quoteValue(r.customer)} appears in ${quoteValue(r.cities)} across ${r.rows} rows`),
    });
  }

  // 1NF: several products in one cell, with the price and quantity left empty.
  const multi = await db.query<{ order_no: string; product_name: string; total: number }>(
    `SELECT order_no, product_name, count(*) OVER ()::int AS total
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name LIKE '%;%'
     ORDER BY row_no
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (multi.rows.length > 0) {
    anomalies.push({
      kind: "first_normal_form",
      explanation: `${multi.rows[0]?.total} rows list several products in one cell, with unit_price and quantity empty, so those products' units are missing from any count and the cell is counted as a product of its own. The normalized design has one order_items row per product.`,
      examples: multi.rows.map((r) => `${quoteValue(r.order_no)}: ${quoteValue(r.product_name)}`),
    });
  }

  // Delete anomaly: a product (and maybe its category) recorded only by one
  // order disappears from the spreadsheet if that order is deleted.
  const single = await db.query<{ product: string; category: string; order_no: string; only_in_category: boolean }>(
    `SELECT f.product_name AS product, f.category, min(f.order_no) AS order_no,
            NOT EXISTS (SELECT 1 FROM staging.flat_sales g
                        WHERE g.org_id = f.org_id AND g.category = f.category
                          AND g.product_name <> f.product_name) AS only_in_category
     FROM staging.flat_sales f
     WHERE f.org_id = $1 AND f.product_name NOT LIKE '%;%'
     GROUP BY f.org_id, f.product_name, f.category
     HAVING count(DISTINCT f.order_no) = 1
     ORDER BY f.product_name
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (single.rows.length > 0) {
    anomalies.push({
      kind: "delete",
      explanation:
        "Some products are recorded only by a single order, so deleting that order would delete the product, its price and possibly its category from the spreadsheet. The normalized design keeps products and categories in their own tables.",
      examples: single.rows.map(
        (r) => `${quoteValue(r.product)} exists only through ${quoteValue(r.order_no)}${r.only_in_category ? `, and so does its category ${quoteValue(r.category)}` : ""}`,
      ),
    });
  }

  // Insert anomaly: structural, so there is no row to point at. It is always true of the design.
  anomalies.push({
    kind: "insert",
    explanation:
      "The spreadsheet has no product or customer list of its own, so a new product or customer can't be recorded until they appear in a sale. The normalized design can add either with no order (see products_never_sold in answer_business_question).",
    examples: [],
  });

  return anomalies;
}
