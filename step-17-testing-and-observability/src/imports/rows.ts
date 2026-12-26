import type { Db } from "../db/client";
import { quoteValue } from "../tools/untrusted";
import { type ImportRow, type ValidRow, ValidRowSchema } from "./schema";
import { type NewImportedOrder, type RowOutcome, customersByEmail, insertOrders, productsByName } from "./store";

/**
 * Turns one message's rows into orders, inside the caller's transaction, and
 * returns every row's outcome: done, or failed with a reason a person can act
 * on. Nothing here throws for bad data. A throw means the database itself
 * failed, and the caller retries the message.
 *
 * An order is saved whole or not at all: if one of its lines is bad, its other
 * lines fail too, saying which row to fix. Half an order would be worse than
 * none, because its total would be wrong and nothing would say so.
 */
export async function importRows(db: Db, orgId: string, rows: ImportRow[], today: string): Promise<RowOutcome[]> {
  const outcomes = new Map<number, RowOutcome>();
  const fail = (row: ImportRow, reason: string) =>
    outcomes.set(row.rowNo, { rowNo: row.rowNo, orderNo: row.orderNo, status: "failed", reason });

  // 1. Each row's own values.
  const valid: { row: ImportRow; value: ValidRow }[] = [];
  for (const row of rows) {
    const parsed = ValidRowSchema.safeParse(row);
    if (!parsed.success) fail(row, parsed.error.issues[0]?.message ?? "The row's values are not valid.");
    else if (parsed.data.orderDate > today) fail(row, `order_date ${parsed.data.orderDate} is in the future.`);
    else valid.push({ row, value: parsed.data });
  }

  // 2. The customers and products the rows name, looked up once for the whole
  // message. Row-level security hides other companies' rows, so a name that
  // belongs to someone else is simply not found.
  const customers = await customersByEmail(db, orgId, [...new Set(valid.map((v) => v.value.customerEmail))]);
  const products = await productsByName(db, orgId, [...new Set(valid.map((v) => v.value.product.toLowerCase()))]);
  const productIdOf = (name: string): string | "none" | "many" => {
    const same = products.filter((p) => p.name.toLowerCase() === name.toLowerCase());
    const exact = same.filter((p) => p.name === name);
    if (exact.length === 1) return exact[0]!.productId;
    if (same.length === 1) return same[0]!.productId;
    return same.length === 0 ? "none" : "many";
  };

  // 3. Build the orders: lines with the same order_no, in file order.
  type Draft = NewImportedOrder & { rows: ImportRow[]; badRow: number | null };
  const drafts = new Map<string, Draft>();
  for (const { row, value } of valid) {
    const customerId = customers.get(value.customerEmail);
    const productId = productIdOf(value.product);
    let draft = drafts.get(value.orderNo);

    let problem: string | null = null;
    if (!customerId) problem = `No customer with the email ${quoteValue(value.customerEmail, 80)} was found. Add the customer first, or fix the email.`;
    else if (productId === "none") problem = `No product named ${quoteValue(value.product, 80)} was found. Use the exact catalog name.`;
    else if (productId === "many") problem = `More than one product is named ${quoteValue(value.product, 80)} apart from upper and lower case. Use the exact catalog name.`;
    else if (draft && draft.badRow === null && (draft.customerId !== customerId || draft.orderDate !== value.orderDate)) {
      problem = `This line's customer or date differs from the first line of order ${quoteValue(value.orderNo, 40)}. One order has one customer and one date.`;
    } else if (draft?.lines.some((l) => l.productId === productId)) {
      problem = `${quoteValue(value.product, 80)} is listed twice in order ${quoteValue(value.orderNo, 40)}. List each product once and add the quantities together.`;
    }

    if (!draft) {
      draft = { orderNo: value.orderNo, customerId: customerId ?? "", orderDate: value.orderDate, lines: [], rows: [], badRow: null };
      drafts.set(value.orderNo, draft);
    }
    draft.rows.push(row);
    if (problem) {
      fail(row, problem);
      draft.badRow ??= row.rowNo;
    } else {
      draft.lines.push({ productId: productId as string, quantity: value.quantity, unitPrice: value.unitPrice });
    }
  }
  // A row that failed step 1 also spoils its order.
  for (const row of rows) {
    const draft = drafts.get(row.orderNo);
    if (draft && outcomes.has(row.rowNo) && !draft.rows.includes(row)) draft.badRow ??= row.rowNo;
  }

  // 4. Save the orders that are whole.
  const whole = [...drafts.values()].filter((d) => d.badRow === null);
  const saved = await insertOrders(db, orgId, whole);

  for (const draft of drafts.values()) {
    for (const row of draft.rows) {
      if (outcomes.has(row.rowNo)) continue;
      if (draft.badRow !== null) {
        fail(row, `Not imported because row ${draft.badRow} of the same order (${quoteValue(draft.orderNo, 40)}) failed. Fix that row and import the order again.`);
      } else if (!saved.has(draft.orderNo)) {
        fail(row, `An order numbered ${quoteValue(draft.orderNo, 40)} already exists, so this one was not imported.`);
      } else {
        outcomes.set(row.rowNo, { rowNo: row.rowNo, orderNo: row.orderNo, status: "done", reason: null });
      }
    }
  }

  return rows.map((row) => outcomes.get(row.rowNo)!);
}
