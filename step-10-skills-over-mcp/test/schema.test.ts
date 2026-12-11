import { describe, expect, it } from "vitest";
import { copyDemoCompany, DEMO_ORG_ID } from "../db/seed";
import type { Db } from "../src/db/client";
import { withOwnerDb } from "./db";

// These check the normalized design built by migrations 0002 to 0004 against
// this run's own Neon database. Tests that change data run in a transaction
// and roll it back, so the test files can share the database. They run as the
// owner, because they check the design and the seed across several companies;
// the row-level security checks run as the connector (data-matrix.test.ts).

/** Runs `run` in a transaction that is always rolled back. */
function inRolledBackTransaction<T>(run: (db: Db) => Promise<T>): Promise<T> {
  return withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await run(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

/** A company ID no other test uses. */
const newOrgId = () => `org_test_${crypto.randomUUID()}`;

async function demoCounts(db: Db, orgId = DEMO_ORG_ID) {
  const { rows } = await db.query<Record<string, string>>(
    `SELECT (SELECT count(*) FROM customers   WHERE org_id = $1) AS customers,
            (SELECT count(*) FROM categories  WHERE org_id = $1) AS categories,
            (SELECT count(*) FROM products    WHERE org_id = $1) AS products,
            (SELECT count(*) FROM orders      WHERE org_id = $1) AS orders,
            (SELECT count(*) FROM order_items WHERE org_id = $1) AS order_items,
            (SELECT sum(quantity * unit_price) FROM order_items WHERE org_id = $1) AS revenue`,
    [orgId],
  );
  return rows[0];
}

describe("the 3NF sales schema", () => {
  it("holds the same sales as the flat spreadsheet, in the demo company", async () => {
    const counts = await withOwnerDb((db) => demoCounts(db));
    expect(counts).toEqual({
      customers: "12",
      categories: "6",
      products: "16",
      orders: "305",
      // 692 flat rows, minus 4 multi-product rows, plus the 10 products in them.
      order_items: "698",
      revenue: "110438.40",
    });
  });

  it("splits a multi-product cell into one line per product (1NF)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ name: string; quantity: number; unit_price: string }>(
        `SELECT p.name, i.quantity, i.unit_price
         FROM orders o
         JOIN order_items i USING (org_id, order_id)
         JOIN products p USING (org_id, product_id)
         WHERE o.org_id = $1 AND o.order_no = 'SO-2025-0303'
         ORDER BY p.name`,
        [DEMO_ORG_ID],
      ),
    );
    expect(rows).toEqual([
      { name: "Extension Cord 5 m", quantity: 4, unit_price: "9.80" },
      { name: "LED Bulb 9W (10 pack)", quantity: 2, unit_price: "15.20" },
      { name: "Wall Switch (single)", quantity: 10, unit_price: "2.40" },
    ]);
  });

  it("stores each customer's city once, so it can't contradict itself", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ city: string }>(`SELECT city FROM customers WHERE org_id = $1 AND name = 'Al-Noor Traders'`, [
        DEMO_ORG_ID,
      ]),
    );
    expect(rows).toEqual([{ city: "Hyderabad" }]);

    const updated = await inRolledBackTransaction((db) =>
      db.query(`UPDATE customers SET city = 'Karachi' WHERE org_id = $1 AND name = 'Al-Noor Traders'`, [DEMO_ORG_ID]),
    );
    expect(updated.rowCount).toBe(1); // the flat table needed 53
  });

  it("keeps the price each order paid when the list price changes", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ list_price: string; paid: string[] }>(
        `SELECT p.list_price, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS paid
         FROM products p JOIN order_items i USING (org_id, product_id)
         WHERE p.org_id = $1 AND p.name = 'Cordless Drill 18V'
         GROUP BY p.list_price`,
        [DEMO_ORG_ID],
      ),
    );
    expect(rows).toEqual([{ list_price: "94.00", paid: ["89.00", "94.00"] }]);
  });

  it("can add a product nobody has bought yet (no insert anomaly)", async () => {
    await inRolledBackTransaction(async (db) => {
      const inserted = await db.query(
        `INSERT INTO products (org_id, category_id, name, list_price)
         SELECT $1, category_id, 'Pipe Wrench 14 in', 21.00 FROM categories WHERE org_id = $1 AND name = 'Hand Tools'`,
        [DEMO_ORG_ID],
      );
      expect(inserted.rowCount).toBe(1);
      const after = await demoCounts(db);
      expect(after).toMatchObject({ orders: "305", customers: "12" });
    });
  });

  it("keeps the ladder and its category when its only order is deleted (no delete anomaly)", async () => {
    await inRolledBackTransaction(async (db) => {
      await db.query(`DELETE FROM orders WHERE org_id = $1 AND order_no = 'SO-2025-0301'`, [DEMO_ORG_ID]);
      const { rows } = await db.query<{ name: string; category: string; list_price: string }>(
        `SELECT p.name, c.name AS category, p.list_price
         FROM products p JOIN categories c USING (org_id, category_id)
         WHERE p.org_id = $1 AND p.name = 'Aluminium Ladder 6-step'`,
        [DEMO_ORG_ID],
      );
      expect(rows).toEqual([{ name: "Aluminium Ladder 6-step", category: "Access Equipment", list_price: "79.00" }]);
    });
  });
});

describe("the company in every key", () => {
  it("refuses an order that points at another company's customer", async () => {
    const other = newOrgId();
    // customer_id 1 exists, but only in the demo company.
    await expect(
      withOwnerDb((db) =>
        db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'SO-X-1', 1, '2025-06-01')`, [
          other,
        ]),
      ),
    ).rejects.toMatchObject({ code: "23503" }); // foreign_key_violation
  });

  it("refuses an order line that points at another company's order or product", async () => {
    const other = newOrgId();
    await expect(
      withOwnerDb((db) =>
        db.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 1, 1.00)`, [
          other,
        ]),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
});

describe("the constraints", () => {
  it.each([
    ["a quantity of zero", `UPDATE order_items SET quantity = 0 WHERE org_id = $1`, "23514"],
    ["a negative price", `UPDATE products SET list_price = -1 WHERE org_id = $1`, "23514"],
    ["an email in capitals", `UPDATE customers SET email = upper(email) WHERE org_id = $1`, "23514"],
    ["a blank customer name", `UPDATE customers SET name = '  ' WHERE org_id = $1`, "23514"],
    ["a missing order date", `UPDATE orders SET order_date = NULL WHERE org_id = $1`, "23502"],
    ["two customers with one email", `UPDATE customers SET email = 'same@example.com' WHERE org_id = $1`, "23505"],
    ["a repeated order number", `UPDATE orders SET order_no = 'SO-1' WHERE org_id = $1`, "23505"],
  ])("refuses %s", async (_name, sql, code) => {
    // Rolled back, so a missing constraint fails this test without changing the data.
    await expect(inRolledBackTransaction((db) => db.query(sql, [DEMO_ORG_ID]))).rejects.toMatchObject({ code });
  });
});

describe("the seed script's copy", () => {
  it("copies the demo sales into a company once, and leaves the demo company alone", async () => {
    const mine = newOrgId();
    const before = await withOwnerDb((db) => demoCounts(db));

    const first = await withOwnerDb((db) => copyDemoCompany(db, mine));
    expect(first).toEqual({
      copied: true,
      counts: { customers: 12, categories: 6, products: 16, orders: 305, order_items: 698, flat_sales: 692 },
    });
    expect(await withOwnerDb((db) => demoCounts(db, mine))).toEqual(before);

    const second = await withOwnerDb((db) => copyDemoCompany(db, mine));
    expect(second).toMatchObject({ copied: false });
    expect(await withOwnerDb((db) => demoCounts(db, mine))).toEqual(before);
    expect(await withOwnerDb((db) => demoCounts(db))).toEqual(before);
  }, 120_000); // six connections and two copies: slow from far away

  it("refuses to copy the demo company into itself", async () => {
    expect(await withOwnerDb((db) => copyDemoCompany(db, DEMO_ORG_ID))).toMatchObject({ copied: false });
  });
});
