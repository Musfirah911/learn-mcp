/**
 * The ten business questions the server can answer, each a fixed SQL query.
 *
 * This file is the whole of what the model can ask the sales database. The
 * model picks a question by name and may give a year and a row limit; it never
 * sends SQL, a table name or a column name. Every query is written here,
 * reviewed here, and takes exactly three parameters:
 *
 *   $1  the company (org_id), always from the verified token, never the model
 *   $2  a year, or NULL for all time
 *   $3  the most rows to return
 *
 * Postgres sends parameters separately from the SQL text, so no value can ever
 * change what a query does (no SQL injection, book lesson 19.5).
 *
 * Six questions also have a `flat` query: the same question asked of the old
 * spreadsheet (staging.flat_sales). compare_designs runs both and shows where
 * they disagree. The rest can't be asked of the spreadsheet honestly (it has
 * no product catalog, and no list price apart from what each sale paid).
 *
 * Money is rounded to cents and cast to float8 and counts to int, so the
 * driver returns numbers rather than strings. Dates are formatted as text, so
 * the driver doesn't turn them into JavaScript Dates in the Worker's time zone.
 */

import type { Db } from "../db/client";
import { quoteValue } from "../tools/untrusted";

export const QUESTION_NAMES = [
  "monthly_revenue",
  "revenue_by_category",
  "top_products",
  "top_customers",
  "largest_orders",
  "average_order_value",
  "customers_by_city",
  "revenue_by_city",
  "price_changes",
  "products_never_sold",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

/** A value in a result row. */
export type Cell = string | number | null;
export type Row = Record<string, Cell>;

export type Question = {
  /** A plain-English title, used in the tool's text reply. */
  title: string;
  /** One line for the tool description: what it answers. */
  summary: string;
  /** Whether the question is a ranking, where the caller's limit applies. */
  ranked: boolean;
  /** The columns every row has, in order. */
  columns: string[];
  /** The query against the 3NF tables. */
  sql: string;
  /**
   * The same question against staging.flat_sales, with the same columns, plus
   * the columns that identify a row, so compare_designs can match rows up.
   */
  flat?: { sql: string; key: string[] };
};

// The year filter, written once. A range (not extract(year ...)) lets
// Postgres use the (org_id, order_date) index.
const IN_YEAR = (column: string) =>
  `($2::int IS NULL OR (${column} >= make_date($2::int, 1, 1) AND ${column} < make_date($2::int + 1, 1, 1)))`;

// The joins most questions share. Every join matches org_id as well as the id:
// the keys include the company, so a join can never cross companies.
// Exported for the list and summary queries in orders.ts.
export const LINES = `
  FROM public.order_items i
  JOIN public.orders     o  ON o.org_id = i.org_id  AND o.order_id = i.order_id
  JOIN public.products   p  ON p.org_id = i.org_id  AND p.product_id = i.product_id
  JOIN public.categories c  ON c.org_id = p.org_id  AND c.category_id = p.category_id
  JOIN public.customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id`;

export const REVENUE = `round(sum(i.quantity * i.unit_price), 2)::float8`;

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    summary: "orders, units sold and revenue for each month",
    ranked: false,
    columns: ["month", "orders", "units", "revenue"],
    sql: `
      SELECT to_char(o.order_date, 'YYYY-MM') AS month,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY 1
      ORDER BY 1
      LIMIT $3`,
    flat: {
      key: ["month"],
      sql: `
        SELECT to_char(order_date, 'YYYY-MM') AS month,
               count(DISTINCT order_no)::int AS orders,
               -- Empty on the multi-product rows, so sum() quietly skips them.
               coalesce(sum(quantity), 0)::int AS units,
               round(sum(line_total), 2)::float8 AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY 1
        ORDER BY 1
        LIMIT $3`,
    },
  },

  revenue_by_category: {
    title: "Revenue by category",
    summary: "products sold, units and revenue for each product category, highest revenue first",
    ranked: false,
    columns: ["category", "products", "units", "revenue"],
    sql: `
      SELECT c.name AS category,
             count(DISTINCT p.product_id)::int AS products,
             sum(i.quantity)::int AS units,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY c.category_id, c.name
      ORDER BY revenue DESC, category
      LIMIT $3`,
    flat: {
      key: ["category"],
      sql: `
        SELECT category,
               -- "Claw Hammer 16 oz; Tape Measure 5 m" counts as one more product.
               count(DISTINCT product_name)::int AS products,
               coalesce(sum(quantity), 0)::int AS units,
               round(sum(line_total), 2)::float8 AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY category
        ORDER BY revenue DESC, category
        LIMIT $3`,
    },
  },

  top_products: {
    title: "Top products by revenue",
    summary: "the best-selling products by revenue, with their category and units sold",
    ranked: true,
    columns: ["product", "category", "units", "revenue"],
    sql: `
      SELECT p.name AS product,
             c.name AS category,
             sum(i.quantity)::int AS units,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $3`,
    flat: {
      key: ["product"],
      sql: `
        SELECT product_name AS product,
               category,
               coalesce(sum(quantity), 0)::int AS units,
               round(sum(line_total), 2)::float8 AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY product_name, category
        ORDER BY revenue DESC, product
        LIMIT $3`,
    },
  },

  top_customers: {
    title: "Top customers by revenue",
    summary: "the customers who spent the most, with their city and number of orders",
    ranked: true,
    columns: ["customer", "city", "orders", "revenue"],
    sql: `
      SELECT cu.name AS customer,
             cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $3`,
    flat: {
      key: ["customer"],
      sql: `
        SELECT customer_name AS customer,
               -- A customer can have more than one city here; show them all.
               string_agg(DISTINCT customer_city, ' / ' ORDER BY customer_city) AS city,
               count(DISTINCT order_no)::int AS orders,
               round(sum(line_total), 2)::float8 AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY customer_email, customer_name
        ORDER BY revenue DESC, customer
        LIMIT $3`,
    },
  },

  largest_orders: {
    title: "Largest orders",
    summary: "the biggest single orders by value, with date, customer and number of lines",
    ranked: true,
    columns: ["order_no", "order_date", "customer", "lines", "total"],
    sql: `
      SELECT o.order_no,
             to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
             cu.name AS customer,
             count(*)::int AS lines,
             ${REVENUE} AS total
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY o.order_id, o.order_no, o.order_date, cu.name
      ORDER BY total DESC, o.order_no
      LIMIT $3`,
  },

  average_order_value: {
    title: "Average order value",
    summary: "number of orders, total revenue, and the average, smallest and largest order (one row)",
    ranked: false,
    columns: ["orders", "revenue", "average_order_value", "smallest_order", "largest_order"],
    sql: `
      SELECT count(*)::int AS orders,
             coalesce(round(sum(total), 2), 0)::float8 AS revenue,
             round(avg(total), 2)::float8 AS average_order_value,
             round(min(total), 2)::float8 AS smallest_order,
             round(max(total), 2)::float8 AS largest_order
      FROM (
        SELECT sum(i.quantity * i.unit_price) AS total
        FROM public.order_items i
        JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
        WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
        GROUP BY o.order_id
      ) per_order
      LIMIT $3`,
  },

  customers_by_city: {
    title: "Customers by city",
    summary: "how many customers who ordered are in each city (their current city), and who they are",
    ranked: false,
    columns: ["city", "customers", "names"],
    sql: `
      SELECT cu.city,
             count(*)::int AS customers,
             string_agg(cu.name, ', ' ORDER BY cu.name) AS names
      FROM public.customers cu
      WHERE cu.org_id = $1
        AND EXISTS (SELECT 1 FROM public.orders o
                    WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id
                      AND ${IN_YEAR("o.order_date")})
      GROUP BY cu.city
      ORDER BY customers DESC, city
      LIMIT $3`,
    flat: {
      key: ["city"],
      sql: `
        SELECT customer_city AS city,
               count(DISTINCT customer_email)::int AS customers,
               string_agg(DISTINCT customer_name, ', ' ORDER BY customer_name) AS names
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY customer_city
        ORDER BY customers DESC, city
        LIMIT $3`,
    },
  },

  revenue_by_city: {
    title: "Revenue by customer city",
    summary: "orders and revenue grouped by each customer's current city",
    ranked: false,
    columns: ["city", "orders", "revenue"],
    sql: `
      SELECT cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             ${REVENUE} AS revenue
      ${LINES}
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY cu.city
      ORDER BY revenue DESC, city
      LIMIT $3`,
    flat: {
      key: ["city"],
      sql: `
        SELECT customer_city AS city,
               -- One order can be counted in two cities if its rows disagree.
               count(DISTINCT order_no)::int AS orders,
               round(sum(line_total), 2)::float8 AS revenue
        FROM staging.flat_sales
        WHERE org_id = $1 AND ${IN_YEAR("order_date")}
        GROUP BY customer_city
        ORDER BY revenue DESC, city
        LIMIT $3`,
    },
  },

  price_changes: {
    title: "Products sold at more than one price",
    summary: "products whose sale price changed, with the lowest and highest price paid and today's list price",
    ranked: false,
    columns: ["product", "lowest_price_paid", "highest_price_paid", "list_price", "first_sold", "last_sold"],
    sql: `
      SELECT p.name AS product,
             min(i.unit_price)::float8 AS lowest_price_paid,
             max(i.unit_price)::float8 AS highest_price_paid,
             p.list_price::float8 AS list_price,
             to_char(min(o.order_date), 'YYYY-MM-DD') AS first_sold,
             to_char(max(o.order_date), 'YYYY-MM-DD') AS last_sold
      FROM public.order_items i
      JOIN public.orders   o ON o.org_id = i.org_id AND o.order_id = i.order_id
      JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND ${IN_YEAR("o.order_date")}
      GROUP BY p.product_id, p.name, p.list_price
      HAVING count(DISTINCT i.unit_price) > 1
      ORDER BY product
      LIMIT $3`,
  },

  products_never_sold: {
    title: "Products with no sales",
    summary: "products in the catalog that sold nothing in the period, with category and list price",
    ranked: false,
    columns: ["product", "category", "list_price"],
    sql: `
      SELECT p.name AS product,
             c.name AS category,
             p.list_price::float8 AS list_price
      FROM public.products p
      JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1
        AND NOT EXISTS (SELECT 1
                        FROM public.order_items i
                        JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
                        WHERE i.org_id = p.org_id AND i.product_id = p.product_id
                          AND ${IN_YEAR("o.order_date")})
      ORDER BY product
      LIMIT $3`,
  },
};

/** Whether the company has any sale at all, and any in the year asked about. `orgId` comes from the tenant context. */
export async function salesFound(db: Db, orgId: string, year: number | null): Promise<{ ever: boolean; inPeriod: boolean }> {
  const { rows } = await db.query<{ ever: boolean; in_period: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM public.orders WHERE org_id = $1) AS ever,
            EXISTS (SELECT 1 FROM public.orders WHERE org_id = $1 AND ${IN_YEAR("order_date")}) AS in_period`,
    [orgId, year],
  );
  return { ever: rows[0]?.ever === true, inPeriod: rows[0]?.in_period === true };
}

/**
 * What to say when there is nothing to list. An empty list can be a real
 * answer ("everything sold"), so "no sales yet" is kept for a company with none.
 */
export function emptyAnswer(name: QuestionName, year: number | null, sales: { ever: boolean; inPeriod: boolean }): string {
  if (!sales.ever) return "Your company has no sales recorded yet.";
  const inYear = year === null ? "" : ` in ${year}`;
  const noneInPeriod = `There were no sales${inYear}. Try another year, or leave the year out for all time.`;
  if (!sales.inPeriod) return noneInPeriod;
  if (name === "products_never_sold") return `Good news: every product sold at least once${inYear}.`;
  if (name === "price_changes") return `No product was sold at more than one price${inYear}.`;
  return noneInPeriod;
}

/**
 * The questions compare_designs accepts: exactly those with a flat-table
 * version (a test checks the two lists agree). Written out, rather than
 * filtered from QUESTIONS, so its type is the list of names for the enum.
 */
export const COMPARABLE_QUESTIONS = [
  "monthly_revenue",
  "revenue_by_category",
  "top_products",
  "top_customers",
  "customers_by_city",
  "revenue_by_city",
] as const satisfies readonly QuestionName[];

export type ComparableQuestion = (typeof COMPARABLE_QUESTIONS)[number];

/** A number, a year, a month or a date: nothing a person could write a sentence in. */
const PLAIN_VALUE = /^-?\d+(\.\d+)?$|^\d{4}(-\d{2}(-\d{2})?)?$/;

/** One cell as text. A name or label that a person typed is quoted and shortened (SECURITY.md R3); figures and dates are not. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return "none";
  const text = String(value);
  return typeof value === "string" && !PLAIN_VALUE.test(text) ? quoteValue(text) : text;
}

/** Formats rows as short text lines for the model, one row per line. */
export function rowsAsText(columns: string[], rows: Row[]): string[] {
  return rows.map((row) => "- " + columns.map((c) => `${c}: ${cellText(row[c])}`).join(", "));
}

/** Which design to ask: the 3NF tables, or the old spreadsheet. */
export type Design = "normalized" | "flat";

/**
 * Runs one named question for one company and returns its rows, with
 * `truncated` set if there were more than `limit`.
 *
 * `orgId` must come from the tenant context, never from
 * tool input. Asks for one row more than the limit, to tell whether there
 * were more.
 */
export async function runQuestion(
  db: Db,
  name: QuestionName,
  design: Design,
  orgId: string,
  year: number | null,
  limit: number,
): Promise<{ rows: Row[]; truncated: boolean }> {
  const question = QUESTIONS[name];
  const sql = design === "normalized" ? question.sql : question.flat?.sql;
  if (sql === undefined) throw new Error(`${name} has no ${design} version.`);

  const { rows } = await db.query<Row>(sql, [orgId, year, limit + 1]);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}
