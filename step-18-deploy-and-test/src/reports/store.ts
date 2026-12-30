import type { Db } from "../db/client";
import { LINES, REVENUE } from "../sales/questions";
import { CHECK_ANSWER_STEP, CONFIRM_STEP, type ReportStatus, type ReportSummary, ReportSummarySchema } from "./schema";

/**
 * The SQL behind the sales report. Every function runs inside forTenant, so
 * row-level security applies, and every query also filters by `org_id = $1`
 * itself: the company comes from the verified token (or, in the Workflow, from
 * the re-checked tenant envelope), never from a tool's input.
 *
 * Tools may not run SQL of their own (test/query-check.test.ts), so they and
 * the Workflow call these.
 */

/** Statuses in which a run is still going, so its row may still change. */
const OPEN = ["running", "awaiting_approval"];

/**
 * Records a new run. The Workflow instance is created only after this commits.
 * `endYear` is the last year of a report over several years; leave it out for
 * a single year (the column stays NULL, as it did before step 14).
 */
export async function insertReport(
  db: Db,
  orgId: string,
  input: { reportId: string; createdBy: string; year: number; endYear?: number },
): Promise<void> {
  await db.query(`INSERT INTO public.sales_reports (org_id, report_id, created_by, year, end_year) VALUES ($1, $2, $3, $4, $5)`, [
    orgId,
    input.reportId,
    input.createdBy,
    input.year,
    input.endYear ?? null,
  ]);
}

/**
 * Whether the company has any orders from the first year to the last
 * (inclusive), so a report is worth starting. A range, not extract(year ...),
 * so Postgres can use the (org_id, order_date) index.
 */
export async function rangeHasOrders(db: Db, orgId: string, fromYear: number, toYear: number): Promise<boolean> {
  const { rows } = await db.query<{ found: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM public.orders o
       WHERE o.org_id = $1 AND o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($3::int + 1, 1, 1)
     ) AS found`,
    [orgId, fromYear, toYear],
  );
  return rows[0]?.found === true;
}

/**
 * How many orders a report over these years covers: the size a person is
 * asked to confirm. An indexed count (the same range as rangeHasOrders), run
 * whenever it is needed, so nothing about it is stored.
 */
export async function countOrdersInRange(db: Db, orgId: string, fromYear: number, toYear: number): Promise<number> {
  const { rows } = await db.query<{ orders: number }>(
    `SELECT count(*)::int AS orders
     FROM public.orders o
     WHERE o.org_id = $1 AND o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($3::int + 1, 1, 1)`,
    [orgId, fromYear, toYear],
  );
  return rows[0]?.orders ?? 0;
}

export type ReportRecord = { createdBy: string; year: number; endYear: number | null; status: ReportStatus };

/**
 * The run, if this company has it. Row-level security hides another company's
 * run, so "not ours" and "doesn't exist" look the same here.
 */
export async function findReport(db: Db, orgId: string, reportId: string): Promise<ReportRecord | null> {
  const { rows } = await db.query<{ created_by: string; year: number; end_year: number | null; status: ReportStatus }>(
    `SELECT created_by, year, end_year, status FROM public.sales_reports WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId],
  );
  const row = rows[0];
  return row ? { createdBy: row.created_by, year: row.year, endYear: row.end_year, status: row.status } : null;
}

/**
 * Moves a run to a step. Only a run that is still going changes, so a late
 * retry can't overwrite a run that has already finished.
 */
export async function setStep(db: Db, orgId: string, reportId: string, step: string): Promise<void> {
  await db.query(
    `UPDATE public.sales_reports SET current_step = $3
     WHERE org_id = $1 AND report_id = $2 AND status = ANY ($4::text[])`,
    [orgId, reportId, step.slice(0, 100), OPEN],
  );
}

/**
 * Ends a run that is still going as failed, refused or expired, with the
 * reason. Only a run that is still going changes, so the first reason recorded
 * is the one kept.
 */
export async function stopReport(
  db: Db,
  orgId: string,
  reportId: string,
  status: "failed" | "refused" | "expired",
  reason: string,
  step: string | null,
): Promise<void> {
  await db.query(
    `UPDATE public.sales_reports
     SET status = $3, status_reason = $4, current_step = coalesce($5, current_step)
     WHERE org_id = $1 AND report_id = $2 AND status = ANY ($6::text[])`,
    [orgId, reportId, status, reason.slice(0, 300), step?.slice(0, 100) ?? null, OPEN],
  );
}

/**
 * Takes the run's open question for one answer: moves the row from the question
 * to "checking the answer", only if it is still at the question. Returns false
 * when it isn't (someone answered first, or the run ended), so only the first
 * answer is ever sent. Atomic: it is one UPDATE.
 */
export async function claimConfirmation(db: Db, orgId: string, reportId: string): Promise<boolean> {
  const { rows } = await db.query(
    `UPDATE public.sales_reports SET current_step = $3
     WHERE org_id = $1 AND report_id = $2 AND status = 'running' AND current_step = $4
     RETURNING 1`,
    [orgId, reportId, CHECK_ANSWER_STEP, CONFIRM_STEP],
  );
  return rows.length === 1;
}

/** Puts a claimed question back, when the answer could not be passed on, so it can be answered again. */
export async function releaseConfirmation(db: Db, orgId: string, reportId: string): Promise<void> {
  await db.query(
    `UPDATE public.sales_reports SET current_step = $3
     WHERE org_id = $1 AND report_id = $2 AND status = 'running' AND current_step = $4`,
    [orgId, reportId, CONFIRM_STEP, CHECK_ANSWER_STEP],
  );
}

/** How many of the company's step 12 imports still have rows waiting in the queue. */
export async function runningImports(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ pending: number }>(
    `SELECT count(*)::int AS pending
     FROM public.imports i
     WHERE i.org_id = $1 AND i.status = 'queued'
       AND (SELECT count(*) FROM public.import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id) < i.total_rows`,
    [orgId],
  );
  return rows[0]?.pending ?? 0;
}

// A range (not extract(month ...)) lets Postgres use the (org_id, order_date) index.
const IN_MONTH = `o.order_date >= make_date($3::int, $4::int, 1)
       AND o.order_date < (make_date($3::int, $4::int, 1) + interval '1 month')::date`;

export type MonthTotals = { orders: number; units: number; revenue: number };

/**
 * One month's ledger rows, as a subquery for an INSERT ... SELECT: the month's
 * own totals, then one row per product sold and one per customer who bought.
 * Parameters: $1 company, $3 year, $4 month.
 */
const MONTH_ROWS = `(
       SELECT 'month'::text AS kind, ''::text AS key,
              to_char(make_date($3::int, $4::int, 1), 'YYYY-MM') AS name,
              count(DISTINCT o.order_id)::int AS orders,
              coalesce(sum(i.quantity), 0)::int AS units,
              coalesce(${REVENUE}, 0)::numeric AS revenue
       ${LINES}
       WHERE i.org_id = $1 AND ${IN_MONTH}
       UNION ALL
       SELECT 'product', p.product_id::text, p.name,
              count(DISTINCT o.order_id)::int, sum(i.quantity)::int, ${REVENUE}::numeric
       ${LINES}
       WHERE i.org_id = $1 AND ${IN_MONTH}
       GROUP BY p.product_id, p.name
       UNION ALL
       SELECT 'customer', cu.customer_id::text, cu.name,
              count(DISTINCT o.order_id)::int, sum(i.quantity)::int, ${REVENUE}::numeric
       ${LINES}
       WHERE i.org_id = $1 AND ${IN_MONTH}
       GROUP BY cu.customer_id, cu.name
     ) x`;

/**
 * Adds up one month, in SQL, and writes the month's rows into the ledger: one
 * row for the month, one per product sold and one per customer who bought.
 * Returns only the month's totals, which is all the Workflow saves for the step.
 *
 * Idempotent: the rows' key is (org_id, report_id, month, kind, key), so a
 * step that runs twice writes the same rows. Totals use REVENUE and LINES from
 * src/sales/questions.ts, so a figure here is computed exactly the way
 * get_sales_summary computes it.
 */
export async function loadMonth(db: Db, orgId: string, reportId: string, year: number, month: number): Promise<MonthTotals> {
  await db.query(
    `INSERT INTO public.sales_report_lines (org_id, report_id, month, kind, key, name, orders, units, revenue)
     SELECT $1::text, $2::uuid, $4::int, x.kind, x.key, x.name, x.orders, x.units, x.revenue
     FROM ${MONTH_ROWS}
     ON CONFLICT (org_id, report_id, month, kind, key) DO UPDATE
       SET name = EXCLUDED.name, orders = EXCLUDED.orders, units = EXCLUDED.units, revenue = EXCLUDED.revenue`,
    [orgId, reportId, year, month],
  );
  const { rows } = await db.query<MonthTotals>(
    `SELECT orders, units, revenue::float8 AS revenue
     FROM public.sales_report_lines
     WHERE org_id = $1 AND report_id = $2 AND month = $3 AND kind = 'month' AND key = ''`,
    [orgId, reportId, month],
  );
  return rows[0] ?? { orders: 0, units: 0, revenue: 0 };
}

/**
 * loadMonth for a report over several years. sales_report_lines has no year in
 * its key (January 2024 and January 2025 would collide), so these rows go in
 * sales_report_year_lines, whose key has one. Same rows, same idempotency.
 */
export async function loadYearMonth(db: Db, orgId: string, reportId: string, year: number, month: number): Promise<MonthTotals> {
  await db.query(
    `INSERT INTO public.sales_report_year_lines (org_id, report_id, year, month, kind, key, name, orders, units, revenue)
     SELECT $1::text, $2::uuid, $3::int, $4::int, x.kind, x.key, x.name, x.orders, x.units, x.revenue
     FROM ${MONTH_ROWS}
     ON CONFLICT (org_id, report_id, year, month, kind, key) DO UPDATE
       SET name = EXCLUDED.name, orders = EXCLUDED.orders, units = EXCLUDED.units, revenue = EXCLUDED.revenue`,
    [orgId, reportId, year, month],
  );
  const { rows } = await db.query<MonthTotals>(
    `SELECT orders, units, revenue::float8 AS revenue
     FROM public.sales_report_year_lines
     WHERE org_id = $1 AND report_id = $2 AND year = $3 AND month = $4 AND kind = 'month' AND key = ''`,
    [orgId, reportId, year, month],
  );
  return rows[0] ?? { orders: 0, units: 0, revenue: 0 };
}

/** How many products and customers the finished report lists. */
export const TOP_N = 10;

/**
 * Builds the finished report from the ledger: the year's totals, each month,
 * and the top products and customers by revenue. Totals are summed in SQL
 * (exact numeric), so they match get_sales_summary to the cent.
 */
export async function buildSummary(
  db: Db,
  orgId: string,
  reportId: string,
  year: number,
  note: string | null,
  endYear?: number,
): Promise<ReportSummary> {
  // A report over several years reads the ledger that has the year in its key; a single year reads the original.
  // Both table names are fixed strings here, never input.
  const multi = endYear !== undefined;
  const table = multi ? "public.sales_report_year_lines" : "public.sales_report_lines";
  const yearColumn = multi ? "year" : "$3::int AS year";
  const params = multi ? [orgId, reportId] : [orgId, reportId, year];

  const months = await db.query<{ year: number; month: number; orders: number; units: number; revenue: number }>(
    `SELECT ${yearColumn}, month, orders, units, revenue::float8 AS revenue
     FROM ${table}
     WHERE org_id = $1 AND report_id = $2 AND kind = 'month'
     ORDER BY ${multi ? "year, " : ""}month`,
    params,
  );
  const totals = await db.query<{ orders: number; units: number; revenue: number }>(
    `SELECT coalesce(sum(orders), 0)::int AS orders, coalesce(sum(units), 0)::int AS units,
            coalesce(sum(revenue), 0)::float8 AS revenue
     FROM ${table}
     WHERE org_id = $1 AND report_id = $2 AND kind = 'month'`,
    [orgId, reportId],
  );
  const top = (kind: "product" | "customer") =>
    db.query<{ name: string; orders: number; units: number; revenue: number }>(
      `SELECT max(name) AS name, sum(orders)::int AS orders, sum(units)::int AS units, sum(revenue)::float8 AS revenue
       FROM ${table}
       WHERE org_id = $1 AND report_id = $2 AND kind = $3
       GROUP BY key
       ORDER BY sum(revenue) DESC, max(name)
       LIMIT $4`,
      [orgId, reportId, kind, TOP_N],
    );
  const [products, customers] = [await top("product"), await top("customer")];

  return {
    year,
    ...(multi ? { end_year: endYear } : {}),
    totals: totals.rows[0] ?? { orders: 0, units: 0, revenue: 0 },
    by_month: months.rows.map((m) => ({
      month: `${m.year}-${String(m.month).padStart(2, "0")}`,
      orders: m.orders,
      units: m.units,
      revenue: m.revenue,
    })),
    top_products: products.rows,
    top_customers: customers.rows,
    note,
  };
}

/** Saves the finished report and moves the run to awaiting_approval. Idempotent: the same summary twice leaves the same row. */
export async function saveSummary(db: Db, orgId: string, reportId: string, summary: ReportSummary): Promise<void> {
  await db.query(
    `UPDATE public.sales_reports
     SET summary = $3::jsonb, status = 'awaiting_approval', current_step = 'wait-for-approval'
     WHERE org_id = $1 AND report_id = $2 AND status = ANY ($4::text[])`,
    [orgId, reportId, JSON.stringify(summary), OPEN],
  );
}

/**
 * Publishes a report that is awaiting approval, and returns the run's status
 * afterwards. Idempotent: if an earlier try already published it, nothing
 * changes and the status read back is still "published".
 */
export async function publishReport(db: Db, orgId: string, reportId: string, approverId: string): Promise<ReportStatus | null> {
  await db.query(
    `UPDATE public.sales_reports
     SET status = 'published', approved_by = $3, published_at = now(), current_step = 'done'
     WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, approverId],
  );
  return (await findReport(db, orgId, reportId))?.status ?? null;
}

export type ReportView = {
  reportId: string;
  createdBy: string;
  year: number;
  /** The last year of a report over several years; null for a single year. */
  endYear: number | null;
  status: ReportStatus;
  currentStep: string;
  statusReason: string | null;
  summary: ReportSummary | null;
  approvedBy: string | null;
  startedAt: string;
  publishedAt: string | null;
};

/**
 * One run for get_report_status: the run named, or the caller's own latest
 * when reportId is null. A named run may be anyone's in the caller's company
 * (an admin has to be able to read a report they are asked to approve);
 * row-level security keeps every other company's runs out of sight.
 */
export async function readReport(db: Db, orgId: string, userId: string, reportId: string | null): Promise<ReportView | null> {
  const { rows } = await db.query<{
    report_id: string;
    created_by: string;
    year: number;
    end_year: number | null;
    status: ReportStatus;
    current_step: string;
    status_reason: string | null;
    summary: unknown;
    approved_by: string | null;
    started_at: string;
    published_at: string | null;
  }>(
    `SELECT report_id::text AS report_id, created_by, year, end_year, status, current_step, status_reason, summary, approved_by,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
     FROM public.sales_reports
     WHERE org_id = $1 AND (($3::uuid IS NULL AND created_by = $2) OR report_id = $3::uuid)
     ORDER BY created_at DESC, report_id
     LIMIT 1`,
    [orgId, userId, reportId],
  );
  const found = rows[0];
  if (!found) return null;
  const summary = ReportSummarySchema.safeParse(found.summary);
  return {
    reportId: found.report_id,
    createdBy: found.created_by,
    year: found.year,
    endYear: found.end_year,
    status: found.status,
    currentStep: found.current_step,
    statusReason: found.status_reason,
    summary: summary.success ? summary.data : null,
    approvedBy: found.approved_by,
    startedAt: found.started_at,
    publishedAt: found.published_at,
  };
}
