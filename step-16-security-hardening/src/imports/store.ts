import type { Db } from "../db/client";

/**
 * The SQL for the imports table. Every function runs inside forTenant, so
 * row-level security applies and `orgId` is the company from the verified
 * token (or, in the consumer, from the re-checked tenant envelope).
 */

/** Records a new import. Its messages are sent only after this commits. */
export async function insertImport(
  db: Db,
  orgId: string,
  input: { importId: string; createdBy: string; totalRows: number },
): Promise<void> {
  await db.query(`INSERT INTO public.imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, $4)`, [
    orgId,
    input.importId,
    input.createdBy,
    input.totalRows,
  ]);
}

/**
 * Marks an import that is still queued as refused or failed, with the reason.
 * Only a queued import changes, so the first reason recorded is the one kept.
 */
export async function stopImport(
  db: Db,
  orgId: string,
  importId: string,
  status: "refused" | "failed",
  reason: string,
): Promise<void> {
  await db.query(
    `UPDATE public.imports SET status = $3, status_reason = $4 WHERE org_id = $1 AND import_id = $2 AND status = 'queued'`,
    [orgId, importId, status, reason.slice(0, 300)],
  );
}

export type ImportRecord = { createdBy: string; status: "queued" | "refused" | "failed" };

/**
 * The import, if this company has it. Row-level security hides another
 * company's import, so "not ours" and "doesn't exist" look the same here.
 */
export async function findImport(db: Db, orgId: string, importId: string): Promise<ImportRecord | null> {
  const { rows } = await db.query<{ created_by: string; status: ImportRecord["status"] }>(
    `SELECT created_by, status FROM public.imports WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  return rows[0] ? { createdBy: rows[0].created_by, status: rows[0].status } : null;
}

/**
 * Makes two deliveries of the same import take turns. Held until the
 * transaction ends, so the second one starts only after the first has
 * committed its ledger rows, and then finds them. A transaction-level lock is
 * the kind that works behind Hyperdrive's transaction pooling.
 */
export async function lockImport(db: Db, orgId: string, importId: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('import:' || $1 || ':' || $2))`, [orgId, importId]);
}

/** Which of these rows already have an outcome recorded. */
export async function finishedRows(db: Db, orgId: string, importId: string, rowNos: number[]): Promise<Set<number>> {
  const { rows } = await db.query<{ row_no: number }>(
    `SELECT row_no FROM public.import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY ($3::int[])`,
    [orgId, importId, rowNos],
  );
  return new Set(rows.map((r) => r.row_no));
}

export type RowOutcome = { rowNo: number; orderNo: string; status: "done" | "failed"; reason: string | null };

/**
 * Records each row's outcome, once. ON CONFLICT DO NOTHING on the primary key
 * (org_id, import_id, row_no) is the last line of the idempotency: a row that
 * already has an outcome keeps it, whoever writes second.
 */
export async function recordRows(db: Db, orgId: string, importId: string, outcomes: RowOutcome[]): Promise<void> {
  if (outcomes.length === 0) return;
  await db.query(
    `INSERT INTO public.import_rows (org_id, import_id, row_no, order_no, status, reason)
     SELECT $1, $2, x.row_no, x.order_no, x.status, x.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS x (row_no, order_no, status, reason)
     ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,
    [
      orgId,
      importId,
      outcomes.map((o) => o.rowNo),
      outcomes.map((o) => (o.orderNo === "" ? null : o.orderNo.slice(0, 200))),
      outcomes.map((o) => o.status),
      outcomes.map((o) => o.reason?.slice(0, 300) ?? null),
    ],
  );
}

/** Customers by email (stored in lower case), as email -> customer_id. */
export async function customersByEmail(db: Db, orgId: string, emails: string[]): Promise<Map<string, string>> {
  const { rows } = await db.query<{ email: string; customer_id: string }>(
    `SELECT email, customer_id::text AS customer_id FROM public.customers WHERE org_id = $1 AND email = ANY ($2::text[])`,
    [orgId, emails],
  );
  return new Map(rows.map((r) => [r.email, r.customer_id]));
}

/** Products whose name matches one of these, whatever the case. */
export async function productsByName(db: Db, orgId: string, lowerNames: string[]): Promise<{ productId: string; name: string }[]> {
  const { rows } = await db.query<{ product_id: string; name: string }>(
    `SELECT product_id::text AS product_id, name FROM public.products WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`,
    [orgId, lowerNames],
  );
  return rows.map((r) => ({ productId: r.product_id, name: r.name }));
}

export type NewImportedOrder = {
  orderNo: string;
  customerId: string;
  orderDate: string;
  lines: { productId: string; quantity: number; unitPrice: number }[];
};

/**
 * Saves the orders and their lines in two statements. Returns the order
 * numbers that were saved: one that is missing was already taken (UNIQUE
 * (org_id, order_no)), by an order from outside this import, and none of its
 * lines are written.
 *
 * unit_price comes from the file here, unlike create_order: an old order
 * keeps the price it was charged at the time (migration 0004).
 */
export async function insertOrders(db: Db, orgId: string, orders: NewImportedOrder[]): Promise<Set<string>> {
  if (orders.length === 0) return new Set();
  const { rows } = await db.query<{ order_no: string; order_id: string }>(
    `INSERT INTO public.orders (org_id, order_no, customer_id, order_date)
     SELECT $1, x.order_no, x.customer_id, x.order_date
     FROM unnest($2::text[], $3::bigint[], $4::date[]) AS x (order_no, customer_id, order_date)
     ON CONFLICT (org_id, order_no) DO NOTHING
     RETURNING order_no, order_id::text AS order_id`,
    [orgId, orders.map((o) => o.orderNo), orders.map((o) => o.customerId), orders.map((o) => o.orderDate)],
  );
  const idOf = new Map(rows.map((r) => [r.order_no, r.order_id]));

  const lines = orders.flatMap((o) => {
    const orderId = idOf.get(o.orderNo);
    return orderId ? o.lines.map((l) => ({ orderId, ...l })) : [];
  });
  if (lines.length > 0) {
    await db.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, x.order_id, x.product_id, x.quantity, x.unit_price
       FROM unnest($2::bigint[], $3::bigint[], $4::int[], $5::numeric[]) AS x (order_id, product_id, quantity, unit_price)`,
      [orgId, lines.map((l) => l.orderId), lines.map((l) => l.productId), lines.map((l) => l.quantity), lines.map((l) => l.unitPrice)],
    );
  }
  return new Set(idOf.keys());
}

export type ImportProgress = {
  importId: string;
  status: "queued" | "refused" | "failed";
  statusReason: string | null;
  totalRows: number;
  createdAt: string;
  rowsDone: number;
  rowsFailed: number;
  /** The first failed rows, in file order, up to the limit asked for. */
  failures: { rowNo: number; orderNo: string | null; reason: string }[];
};

/**
 * One import's progress, counted from the ledger: the import named, or the
 * user's latest one when importId is null. Only an import this user started
 * (created_by), in this company (row-level security), is ever returned.
 */
export async function readImportProgress(
  db: Db,
  orgId: string,
  userId: string,
  importId: string | null,
  maxFailures: number,
): Promise<ImportProgress | null> {
  const { rows } = await db.query<{
    import_id: string;
    status: ImportProgress["status"];
    status_reason: string | null;
    total_rows: number;
    created_at: string;
    rows_done: number;
    rows_failed: number;
  }>(
    `SELECT i.import_id::text AS import_id, i.status, i.status_reason, i.total_rows,
            to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            (SELECT count(*) FROM public.import_rows r
              WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'done')::int AS rows_done,
            (SELECT count(*) FROM public.import_rows r
              WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.status = 'failed')::int AS rows_failed
     FROM public.imports i
     WHERE i.org_id = $1 AND i.created_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
     ORDER BY i.created_at DESC, i.import_id
     LIMIT 1`,
    [orgId, userId, importId],
  );
  const found = rows[0];
  if (!found) return null;

  const failures = await db.query<{ row_no: number; order_no: string | null; reason: string | null }>(
    `SELECT row_no, order_no, reason FROM public.import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ORDER BY row_no LIMIT $3`,
    [orgId, found.import_id, maxFailures],
  );

  return {
    importId: found.import_id,
    status: found.status,
    statusReason: found.status_reason,
    totalRows: found.total_rows,
    createdAt: found.created_at,
    rowsDone: found.rows_done,
    rowsFailed: found.rows_failed,
    failures: failures.rows.map((f) => ({ rowNo: f.row_no, orderNo: f.order_no, reason: f.reason ?? "No reason was recorded." })),
  };
}
