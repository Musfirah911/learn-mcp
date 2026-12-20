/**
 * The write behind create_order: one order and its lines, in the caller's
 * transaction.
 *
 * It must be called inside forTenant, which opens the transaction, sets the
 * company for row-level security and commits only if this returns. Anything
 * that throws here rolls the whole order back, so an order is never saved
 * without its lines.
 *
 * Lookups use the company from the token ($1) and run under row-level
 * security, so another company's customer or product is simply not there:
 * this code can't tell "belongs to someone else" from "doesn't exist", and so
 * can't leak the difference.
 *
 * Prices are never taken from the caller. Each line's unit_price is copied
 * from products.list_price inside the INSERT itself, which is the step 5
 * design: the order keeps the price it was charged, even when the list price
 * changes later.
 */

import type { Db } from "../db/client";
import { recordOrderCreated, recordTargetReached } from "../events/emit";
import type { TenantEnvelope } from "../tenant/keys";

export type NewOrder = {
  /** The customer's email, or their exact name (case doesn't matter). */
  customer: string;
  /** Exact product names (case doesn't matter), each listed once. */
  items: { product: string; quantity: number }[];
  /** YYYY-MM-DD. */
  orderDate: string;
};

export type CreatedLine = { product: string; quantity: number; unit_price: number; line_total: number };

export type CreatedOrder = {
  order_no: string;
  order_date: string;
  customer: string;
  lines: CreatedLine[];
  total: number;
};

/** Either the saved order, or why nothing was saved, for a recoverable error. */
export type CreateOrderOutcome =
  /** eventIds: the events recorded with the order. Pass them to publishEvents AFTER the commit. */
  | { ok: true; order: CreatedOrder; orderId: string; eventIds: string[] }
  | { ok: false; reason: "customer_not_found"; customer: string }
  | { ok: false; reason: "customer_ambiguous"; customer: string; emails: string[] }
  | { ok: false; reason: "products_not_found"; products: string[] };

// Email is stored in lower case (a CHECK in migration 0004), so comparing to
// lower($2) uses the (org_id, email) unique index.
const FIND_CUSTOMER = `
  SELECT customer_id::text AS customer_id, name, email
  FROM public.customers
  WHERE org_id = $1 AND (email = lower($2) OR lower(name) = lower($2))
  ORDER BY (email = lower($2)) DESC, email
  LIMIT 5`;

const FIND_PRODUCTS = `
  SELECT product_id::text AS product_id, name
  FROM public.products
  WHERE org_id = $1 AND lower(name) = ANY ($2::text[])`;

// One lock per company and year, held until the transaction ends, so two
// orders created at the same moment can't take the same number. A
// transaction-level lock is the kind that works behind Hyperdrive's
// transaction pooling; a session-level one would not.
const LOCK_ORDER_NUMBERS = `SELECT pg_advisory_xact_lock(hashtext('order_no:' || $1 || ':' || $2))`;

// The highest SO-YYYY-NNNN number this company has used this year.
const LAST_ORDER_NUMBER = `
  SELECT coalesce(max(substring(order_no FROM '^SO-[0-9]{4}-([0-9]+)$')::int), 0) AS last
  FROM public.orders
  WHERE org_id = $1 AND order_no LIKE $2`;

const INSERT_ORDER = `
  INSERT INTO public.orders (org_id, order_no, customer_id, order_date)
  VALUES ($1, $2, $3, $4)
  RETURNING order_id::text AS order_id`;

// unit_price comes from the catalog here, in the same statement, never from
// the caller.
const INSERT_LINES = `
  INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
  SELECT $1, $2, p.product_id, x.quantity, p.list_price
  FROM unnest($3::bigint[], $4::int[]) AS x (product_id, quantity)
  JOIN public.products p ON p.org_id = $1 AND p.product_id = x.product_id
  RETURNING product_id::text AS product_id,
            quantity,
            unit_price::float8 AS unit_price,
            round(quantity * unit_price, 2)::float8 AS line_total`;

/**
 * Saves one order for the company in `by`, which must come from the verified
 * token, together with the events it causes (step 15): they commit or roll
 * back with the order.
 */
export async function createOrder(db: Db, by: TenantEnvelope, order: NewOrder): Promise<CreateOrderOutcome> {
  const { orgId } = by;
  // 1. The customer: an email match wins; a name shared by two customers needs the email.
  const { rows: customers } = await db.query<{ customer_id: string; name: string; email: string }>(FIND_CUSTOMER, [
    orgId,
    order.customer,
  ]);
  const byEmail = customers.filter((c) => c.email === order.customer.toLowerCase());
  const matches = byEmail.length === 1 ? byEmail : customers;
  const customer = matches[0];
  if (!customer) return { ok: false, reason: "customer_not_found", customer: order.customer };
  if (matches.length > 1) {
    return { ok: false, reason: "customer_ambiguous", customer: order.customer, emails: matches.map((c) => c.email) };
  }

  // 2. The products. Names are unique per company, but only case-sensitively,
  // so an exact-case match wins over a case-insensitive one.
  const { rows: products } = await db.query<{ product_id: string; name: string }>(FIND_PRODUCTS, [
    orgId,
    order.items.map((item) => item.product.toLowerCase()),
  ]);
  const resolved = order.items.map((item) => {
    const same = products.filter((p) => p.name.toLowerCase() === item.product.toLowerCase());
    const exact = same.filter((p) => p.name === item.product);
    return { item, product: exact.length === 1 ? exact[0] : same.length === 1 ? same[0] : undefined };
  });
  const missing = resolved.filter((r) => r.product === undefined).map((r) => r.item.product);
  if (missing.length > 0) return { ok: false, reason: "products_not_found", products: missing };

  // 3. The next order number for this company and year, under the lock.
  const year = order.orderDate.slice(0, 4);
  await db.query(LOCK_ORDER_NUMBERS, [orgId, year]);
  const { rows: last } = await db.query<{ last: number }>(LAST_ORDER_NUMBER, [orgId, `SO-${year}-%`]);
  // padStart only pads, so order 10000 becomes SO-2025-10000 rather than being cut short.
  const orderNo = `SO-${year}-${String((last[0]?.last ?? 0) + 1).padStart(4, "0")}`;

  // 4. The order, then its lines.
  const { rows: inserted } = await db.query<{ order_id: string }>(INSERT_ORDER, [
    orgId,
    orderNo,
    customer.customer_id,
    order.orderDate,
  ]);
  const orderId = inserted[0]!.order_id;

  const { rows: lines } = await db.query<Omit<CreatedLine, "product"> & { product_id: string }>(INSERT_LINES, [
    orgId,
    orderId,
    resolved.map((r) => r.product!.product_id),
    resolved.map((r) => r.item.quantity),
  ]);
  // Every product was found a moment ago in this transaction, so a missing
  // line means something is badly wrong: throw, and forTenant rolls back the
  // order as well.
  if (lines.length !== resolved.length) {
    throw new Error(`create_order inserted ${lines.length} of ${resolved.length} lines`);
  }

  // RETURNING has no guaranteed order, so put the lines back in the caller's order.
  const lineFor = new Map(lines.map((line) => [line.product_id, line]));
  const created = resolved.map(({ product }) => {
    const { product_id: _id, ...line } = lineFor.get(product!.product_id)!;
    return { product: product!.name, ...line };
  });
  // Add in cents, so the total has no floating-point dust.
  const totalCents = created.reduce((sum, line) => sum + Math.round(line.line_total * 100), 0);

  // 5. The outbox: the events, in this same transaction.
  const now = new Date();
  const payload = { order_id: orderId, order_no: orderNo, total: totalCents / 100, customer_name: customer.name.slice(0, 200) };
  const eventIds = [
    ...(await recordOrderCreated(db, by, payload, now)),
    ...(await recordTargetReached(db, by, [order.orderDate], now)),
  ];

  return {
    ok: true,
    // The database id, kept next to the order number by submit_draft so a retry can show it.
    orderId,
    eventIds,
    order: {
      order_no: orderNo,
      order_date: order.orderDate,
      customer: customer.name,
      lines: created,
      total: totalCents / 100,
    },
  };
}
