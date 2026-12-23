/**
 * The queries behind list_orders and get_sales_summary.
 *
 * Like questions.ts, every query is fixed here and takes only values as
 * parameters, with the company ($1) always from the verified token. They run
 * inside forTenant, so row-level security applies as well; the explicit
 * `org_id = $1` stays as defence in depth (the bypass query check in the
 * tests relies on it).
 *
 * The summary reuses LINES and REVENUE from questions.ts, so a total here is
 * computed exactly the way answer_business_question computes it.
 */

import * as z from "zod";
import type { Db } from "../db/client";
import { LINES, REVENUE, type Row } from "./questions";

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

/** An inclusive date range. A range (not extract(...)) uses the (org_id, order_date) index. */
const DATE_RANGE = `($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)`;

/**
 * The filters list_orders accepts, over `orders o` joined to `customers cu`:
 *   $1 company, $2 from, $3 to, $4 customer pattern, $5 product pattern.
 * A product filter keeps the orders that contain a matching product; their
 * totals are still the whole order.
 */
const ORDER_FILTER = `
  o.org_id = $1
  AND ${DATE_RANGE}
  AND ($4::text IS NULL OR cu.name ILIKE $4 ESCAPE '\\' OR cu.email ILIKE $4 ESCAPE '\\')
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1
        FROM public.order_items fi
        JOIN public.products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
        WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id
          AND fp.name ILIKE $5 ESCAPE '\\'))`;

/**
 * Turns the user's text into an ILIKE "contains" pattern. % and _ are
 * wildcards in LIKE, so they (and the escape character) are escaped: a
 * search for "50%" finds "50%", not everything starting with "50".
 */
export function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export type OrderFilters = {
  /** First day to include, YYYY-MM-DD, or null. */
  from: string | null;
  /** Last day to include, YYYY-MM-DD, or null. */
  to: string | null;
  /** Part of a customer's name or email, or null. */
  customer: string | null;
  /** Part of a product's name, or null. */
  product: string | null;
};

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

/**
 * Where a page ended: the last order's date and id. Pages are keyset pages
 * on (order_date DESC, order_id DESC), so a new order arriving between calls
 * never shifts or repeats a row the way OFFSET would.
 *
 * The cursor also records whose it is, the company and the user it was made
 * for, and is refused for anyone else (book lesson 18.12, rule 4). It isn't
 * signed: someone who edits it can only name their own company and user,
 * because that is what the check demands.
 */
const cursorSchema = z.strictObject({
  d: z.iso.date().refine((day) => day >= "2000-01-01" && day <= "2100-12-31"),
  // 18 digits always fit a Postgres bigint; 19 could overflow it and fail in the database.
  id: z.string().regex(/^\d{1,18}$/),
  o: z.string().min(1).max(128),
  u: z.string().min(1).max(128),
});

/** Where a page ended. */
export type Cursor = { d: string; id: string };

/** Whose cursor it is: the caller's company and user, from the tenant context. */
export type CursorOwner = { orgId: string; userId: string };

/** Opaque to the model: base64url of a small JSON object. */
export function encodeCursor(cursor: Cursor, owner: CursorOwner): string {
  const json = JSON.stringify({ d: cursor.d, id: cursor.id, o: owner.orgId, u: owner.userId });
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Returns the position, or null if the text isn't a cursor this server made
 * for this company and this user. Both cases return the same null, so the
 * reply can't tell a caller whether a cursor belongs to someone else.
 */
export function decodeCursor(text: string, owner: CursorOwner): Cursor | null {
  try {
    const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const parsed = cursorSchema.safeParse(JSON.parse(atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4))));
    if (!parsed.success) return null;
    const { d, id, o, u } = parsed.data;
    if (o !== owner.orgId || u !== owner.userId) return null;
    return { d, id };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// list_orders
// ---------------------------------------------------------------------------

/**
 * One page of orders, newest first. $6 and $7 are the cursor (or null for
 * the first page), $8 the page size plus one. The page is chosen first and
 * only its orders are then joined to their lines, so a page costs the same
 * however many orders the company has.
 */
export const LIST_ORDERS_PAGE = `
  WITH page AS (
    SELECT o.org_id, o.order_id, o.order_no, o.order_date, cu.name AS customer
    FROM public.orders o
    JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    WHERE ${ORDER_FILTER}
      AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT $8
  )
  SELECT pg.order_id::text AS order_id,
         pg.order_no,
         to_char(pg.order_date, 'YYYY-MM-DD') AS order_date,
         pg.customer,
         count(i.product_id)::int AS lines,
         coalesce(${REVENUE}, 0)::float8 AS total
  FROM page pg
  LEFT JOIN public.order_items i ON i.org_id = pg.org_id AND i.order_id = pg.order_id
  GROUP BY pg.org_id, pg.order_id, pg.order_no, pg.order_date, pg.customer
  ORDER BY pg.order_date DESC, pg.order_id DESC`;

/** How many orders match the filters, and their revenue, across every page. */
export const LIST_ORDERS_MATCHING = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(${REVENUE}, 0)::float8 AS revenue
  FROM public.orders o
  JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE ${ORDER_FILTER}`;

export type OrderRow = { order_no: string; order_date: string; customer: string; lines: number; total: number };

export type OrderPage = {
  orders: OrderRow[];
  /** Pass back to get the next page; null on the last page. */
  nextCursor: string | null;
  /** Every order the filters match, not just this page. */
  matching: { orders: number; revenue: number };
};

/** One page of the company's orders. `owner` must come from the tenant context. */
export async function listOrders(
  db: Db,
  owner: CursorOwner,
  filters: OrderFilters,
  limit: number,
  after: Cursor | null,
): Promise<OrderPage> {
  const filterParams = [
    owner.orgId,
    filters.from,
    filters.to,
    filters.customer === null ? null : containsPattern(filters.customer),
    filters.product === null ? null : containsPattern(filters.product),
  ];

  // One row more than the page, to tell whether there is a next page.
  const { rows } = await db.query<OrderRow & { order_id: string }>(LIST_ORDERS_PAGE, [
    ...filterParams,
    after?.d ?? null,
    after?.id ?? null,
    limit + 1,
  ]);
  const { rows: matching } = await db.query<{ orders: number; revenue: number }>(LIST_ORDERS_MATCHING, filterParams);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    // The internal order_id stays inside the cursor; people quote order_no.
    orders: page.map(({ order_id: _id, ...order }) => order),
    nextCursor: rows.length > limit && last ? encodeCursor({ d: last.order_date, id: last.order_id }, owner) : null,
    matching: matching[0] ?? { orders: 0, revenue: 0 },
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary
// ---------------------------------------------------------------------------

export const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
export type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

/**
 * One query per grouping: $1 company, $2 from, $3 to, $4 the most rows.
 * `groups` (a window count, taken before LIMIT) says how many rows there
 * were in all, so the reply can say "12 of 30".
 */
export const SUMMARY: Record<SummaryGroup, { columns: string[]; sql: string }> = {
  // The latest months, shown oldest first so they read as a timeline.
  month: {
    columns: ["month", "orders", "units", "revenue"],
    sql: `
      SELECT * FROM (
        SELECT to_char(o.order_date, 'YYYY-MM') AS month,
               count(DISTINCT o.order_id)::int AS orders,
               sum(i.quantity)::int AS units,
               ${REVENUE} AS revenue,
               count(*) OVER ()::int AS groups
        ${LINES}
        WHERE i.org_id = $1 AND ${DATE_RANGE}
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT $4
      ) latest
      ORDER BY month`,
  },
  product: {
    columns: ["product", "category", "orders", "units", "revenue"],
    sql: `
      SELECT p.name AS product,
             c.name AS category,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             ${REVENUE} AS revenue,
             count(*) OVER ()::int AS groups
      ${LINES}
      WHERE i.org_id = $1 AND ${DATE_RANGE}
      GROUP BY p.product_id, p.name, c.name
      ORDER BY revenue DESC, product
      LIMIT $4`,
  },
  customer: {
    columns: ["customer", "city", "orders", "units", "revenue"],
    sql: `
      SELECT cu.name AS customer,
             cu.city,
             count(DISTINCT o.order_id)::int AS orders,
             sum(i.quantity)::int AS units,
             ${REVENUE} AS revenue,
             count(*) OVER ()::int AS groups
      ${LINES}
      WHERE i.org_id = $1 AND ${DATE_RANGE}
      GROUP BY cu.customer_id, cu.name, cu.city
      ORDER BY revenue DESC, customer
      LIMIT $4`,
  },
};

/** The whole period's totals. Orders are counted once, however many groups they touch. */
export const SUMMARY_TOTALS = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(${REVENUE}, 0)::float8 AS revenue
  ${LINES}
  WHERE i.org_id = $1 AND ${DATE_RANGE}`;

export type SalesSummary = {
  columns: string[];
  rows: Row[];
  /** How many groups there were in all. */
  groups: number;
  truncated: boolean;
  totals: { orders: number; units: number; revenue: number };
};

/** Sales grouped by month, product or customer. `orgId` must come from the verified token. */
export async function salesSummary(
  db: Db,
  orgId: string,
  groupBy: SummaryGroup,
  from: string | null,
  to: string | null,
  limit: number,
): Promise<SalesSummary> {
  const { columns, sql } = SUMMARY[groupBy];
  const { rows } = await db.query<Row & { groups: number }>(sql, [orgId, from, to, limit]);
  const { rows: totals } = await db.query<SalesSummary["totals"]>(SUMMARY_TOTALS, [orgId, from, to]);

  const groups = rows[0]?.groups ?? 0;
  return {
    columns,
    rows: rows.map(({ groups: _g, ...row }) => row),
    groups,
    truncated: groups > rows.length,
    totals: totals[0] ?? { orders: 0, units: 0, revenue: 0 },
  };
}
