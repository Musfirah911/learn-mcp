import type { ClientBase } from "pg";

/**
 * Copies the demo company's sales data into another company, so a signed-in
 * account sees data in its own company.
 *
 * The migrations load the sample sales into the demo company (org_demo). Your
 * own company's ID is made by Better Auth when you sign in, so no migration can
 * know it: this copy runs once per company, from scripts/neon-seed.ts.
 *
 * It copies both designs: the 3NF tables the business questions read, and the
 * flat spreadsheet (staging.flat_sales) that compare_designs reads beside them.
 *
 * Every key includes org_id, so the copy keeps the demo rows' IDs and only
 * changes the company. The two companies' rows can't collide or point at each
 * other, because every primary and foreign key includes the company.
 */

export const DEMO_ORG_ID = "org_demo";

export type SeedResult =
  | { copied: true; counts: Record<SeedTable, number> }
  | { copied: false; reason: string };

type SeedTable = "customers" | "categories" | "products" | "orders" | "order_items" | "flat_sales";

/** Only the client calls this needs, so a Pool or a Client both work. */
type Queryable = Pick<ClientBase, "query">;

// Parents before children, so every foreign key finds its row.
const NORMALIZED_COPIES: { table: SeedTable; sql: string }[] = [
  {
    table: "customers",
    sql: `INSERT INTO public.customers (org_id, customer_id, name, email, city)
          SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2`,
  },
  {
    table: "categories",
    sql: `INSERT INTO public.categories (org_id, category_id, name)
          SELECT $1, category_id, name FROM public.categories WHERE org_id = $2`,
  },
  {
    table: "products",
    sql: `INSERT INTO public.products (org_id, product_id, category_id, name, list_price)
          SELECT $1, product_id, category_id, name, list_price FROM public.products WHERE org_id = $2`,
  },
  {
    table: "orders",
    sql: `INSERT INTO public.orders (org_id, order_id, order_no, customer_id, order_date)
          SELECT $1, order_id, order_no, customer_id, order_date FROM public.orders WHERE org_id = $2`,
  },
  {
    table: "order_items",
    sql: `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
          SELECT $1, order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2`,
  },
];

// The spreadsheet, mess and all, so compare_designs has something to compare.
const FLAT_COPY: { table: SeedTable; sql: string } = {
  table: "flat_sales",
  sql: `INSERT INTO staging.flat_sales
          (row_no, org_id, order_no, order_date, customer_name, customer_email, customer_city,
           product_name, category, unit_price, quantity, line_total)
        SELECT row_no, $1, order_no, order_date, customer_name, customer_email, customer_city,
               product_name, category, unit_price, quantity, line_total
        FROM staging.flat_sales WHERE org_id = $2`,
};

/**
 * Copies the demo data into `orgId`, all or nothing. Each design is copied
 * only if the company doesn't have it yet, so running it twice is safe, and a
 * company seeded before the flat copy existed gets just the flat sheet.
 */
export async function copyDemoCompany(db: Queryable, orgId: string): Promise<SeedResult> {
  const target = orgId.trim();
  if (target === "") return { copied: false, reason: "No company ID was given." };
  if (target === DEMO_ORG_ID) return { copied: false, reason: `${DEMO_ORG_ID} is the demo company itself.` };

  await db.query("BEGIN");
  try {
    // Two seed runs for one company at once would both see it empty. This lock
    // makes the second wait until the first has committed. It is released at
    // the end of the transaction.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('seed:' || $1))`, [target]);

    const { rows } = await db.query<{ has_sales: boolean; has_flat: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM public.customers WHERE org_id = $1)
           OR EXISTS (SELECT 1 FROM public.categories WHERE org_id = $1) AS has_sales,
              EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1) AS has_flat`,
      [target],
    );
    const hasSales = rows[0]?.has_sales ?? false;
    const hasFlat = rows[0]?.has_flat ?? false;
    if (hasSales && hasFlat) {
      await db.query("ROLLBACK");
      return { copied: false, reason: `Company ${target} already has sales data, so nothing was copied.` };
    }

    const counts: Record<SeedTable, number> = {
      customers: 0, categories: 0, products: 0, orders: 0, order_items: 0, flat_sales: 0,
    };
    const copies = [...(hasSales ? [] : NORMALIZED_COPIES), ...(hasFlat ? [] : [FLAT_COPY])];
    for (const { table, sql } of copies) {
      const result = await db.query(sql, [target, DEMO_ORG_ID]);
      counts[table] = result.rowCount ?? 0;
    }
    if ((!hasSales && counts.orders === 0) || (!hasFlat && counts.flat_sales === 0)) {
      throw new Error(`The demo company has no sales. Run the migrations first (npm run neon:migrate).`);
    }

    await db.query("COMMIT");
    return { copied: true, counts };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
