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
 *
 * Row-level security (migration 0007) is forced on these tables, so this script
 * sets the company the way the Worker does, with set_config(..., true), and
 * never relies on its role skipping the policies. (The owner role it runs as
 * happens to have BYPASSRLS in Neon, but a copy that only works because of
 * that would break the day the role is tightened.) One policy-respecting
 * transaction can't read one company and write another in a single INSERT ...
 * SELECT, so it reads the demo rows into temporary tables first, which have no
 * row-level security and vanish at COMMIT, then switches company and writes.
 */

export const DEMO_ORG_ID = "org_demo";

export type SeedResult =
  | { copied: true; counts: Record<SeedTable, number> }
  | { copied: false; reason: string };

type SeedTable = "customers" | "categories" | "products" | "orders" | "order_items" | "flat_sales";

/** Only the client calls this needs, so a Pool or a Client both work. */
type Queryable = Pick<ClientBase, "query">;

type Copy = { table: SeedTable; source: string; columns: string };

// Parents before children, so every foreign key finds its row. Every column
// except org_id, which the copy replaces with the target company.
const NORMALIZED_COPIES: Copy[] = [
  { table: "customers", source: "public.customers", columns: "customer_id, name, email, city" },
  { table: "categories", source: "public.categories", columns: "category_id, name" },
  { table: "products", source: "public.products", columns: "product_id, category_id, name, list_price, description" },
  { table: "orders", source: "public.orders", columns: "order_id, order_no, customer_id, order_date" },
  { table: "order_items", source: "public.order_items", columns: "order_id, product_id, quantity, unit_price" },
];

// The spreadsheet, mess and all, so compare_designs has something to compare.
const FLAT_COPY: Copy = {
  table: "flat_sales",
  source: "staging.flat_sales",
  columns:
    "row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity, line_total",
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

  const setCompany = (company: string) => db.query(`SELECT set_config('app.tenant_id', $1, true)`, [company]);

  await db.query("BEGIN");
  try {
    // Two seed runs for one company at once would both see it empty. This lock
    // makes the second wait until the first has committed. It is released at
    // the end of the transaction.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext('seed:' || $1))`, [target]);

    // What the target company already has, seen as that company.
    await setCompany(target);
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

    const copies = [...(hasSales ? [] : NORMALIZED_COPIES), ...(hasFlat ? [] : [FLAT_COPY])];

    // Read the demo rows, as the demo company. Table names are fixed above,
    // never input, so they can be written into the SQL.
    await setCompany(DEMO_ORG_ID);
    for (const { table, source, columns } of copies) {
      await db.query(
        `CREATE TEMP TABLE seed_${table} ON COMMIT DROP AS SELECT ${columns} FROM ${source} WHERE org_id = $1`,
        [DEMO_ORG_ID],
      );
    }

    // Write them, as the target company.
    await setCompany(target);
    const counts: Record<SeedTable, number> = {
      customers: 0, categories: 0, products: 0, orders: 0, order_items: 0, flat_sales: 0,
    };
    for (const { table, source, columns } of copies) {
      const result = await db.query(
        `INSERT INTO ${source} (org_id, ${columns}) SELECT $1, ${columns} FROM seed_${table}`,
        [target],
      );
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
