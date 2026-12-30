import * as z from "zod";
import { TenantEnvelopeSchema } from "../tenant/keys";
import { EARLIEST_DATE, isVisibleText } from "../tools/validation";
import { TraceContextSchema } from "../trace-context";

/**
 * The shapes shared by the two ends of the order-imports queue: the tool that
 * sends (bulk_import_orders) and the consumer that receives. One schema, so
 * the consumer checks exactly what the tool promised to send.
 */

/** The CSV's header, in this order. */
export const CSV_COLUMNS = ["order_no", "order_date", "customer_email", "product", "quantity", "unit_price"] as const;

/** Limits on one import. The CSV travels through the model's context, so it stays small. */
export const MAX_CSV_BYTES = 64_000;
export const MAX_ROWS = 500;
/** The longest value one cell may hold. */
export const MAX_CELL = 200;
/** Rows per queue message. */
export const ROWS_PER_MESSAGE = 50;

const cell = z.string().max(MAX_CELL);

/**
 * One CSV row, as text. The tool checks only the file's shape (header, sizes,
 * cell count); whether a date is a date or a product exists is checked by the
 * consumer, which records a bad row as failed with a reason instead of
 * refusing the whole file.
 */
export const ImportRowSchema = z.strictObject({
  /** 1 is the first row after the header. With importId, the idempotency key. */
  rowNo: z.number().int().min(1).max(MAX_ROWS),
  orderNo: cell,
  orderDate: cell,
  customerEmail: cell,
  product: cell,
  quantity: cell,
  unitPrice: cell,
});

export type ImportRow = z.infer<typeof ImportRowSchema>;

/** One queue message: up to 50 rows of one import, in the step 7 tenant envelope. */
export const ImportMessageSchema = z.strictObject({
  /** The message format's version, so a later change can tell old messages apart. */
  v: z.literal(1),
  /** Who the work is for. The consumer re-checks this person's membership and role. */
  tenant: TenantEnvelopeSchema,
  importId: z.uuid(),
  trace: TraceContextSchema,
  // Up to MAX_ROWS because an order with more than 50 lines gets a message of its own (csv.ts). The whole
  // file is at most MAX_CSV_BYTES, so a message stays well under the queue's 128 KB limit.
  rows: z
    .array(ImportRowSchema)
    .min(1)
    .max(MAX_ROWS)
    .refine((rows) => new Set(rows.map((r) => r.rowNo)).size === rows.length, { error: "row numbers must be unique" }),
});

export type ImportMessage = z.infer<typeof ImportMessageSchema>;

/** The queue bulk_import_orders sends to, and the queue its failed messages end in (cloudflare.config.ts). */
export const IMPORT_QUEUE = "learn-mcp-step-18-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-18-order-imports-dlq";
/** Staging's dead-letter queue: a different queue, handled the same way. */
export const STAGING_IMPORT_DLQ = "learn-mcp-step-18-staging-order-imports-dlq";
export const isDeadLetterQueue = (queue: string): boolean => queue === IMPORT_DLQ || queue === STAGING_IMPORT_DLQ;

/** The largest values a row may hold. */
export const MAX_QUANTITY = 10_000;
export const MAX_UNIT_PRICE = 99_999_999.99;

/**
 * A row's values, checked. The consumer parses each row with this; a row that
 * fails is recorded as failed with the first message below, never retried:
 * the same text would fail the same way every time.
 */
export const ValidRowSchema = z.object({
  orderNo: z
    .string()
    .min(1, { error: "order_no is empty." })
    .max(50, { error: "order_no is longer than 50 characters." })
    .refine(isVisibleText, { error: "order_no has a hidden character in it." }),
  orderDate: z.iso
    .date({ error: "order_date must be a date written YYYY-MM-DD." })
    // Only the lower bound: a date in the future already gets its own, clearer reason in rows.ts.
    .refine((day) => day >= EARLIEST_DATE, { error: `order_date can't be before ${EARLIEST_DATE}.` }),
  customerEmail: z
    .string()
    .min(1, { error: "customer_email is empty." })
    .transform((email) => email.toLowerCase()),
  product: z.string().min(1, { error: "product is empty." }),
  quantity: z
    .string()
    .regex(/^[0-9]{1,6}$/, { error: "quantity must be a whole number." })
    .transform(Number)
    .refine((n) => n >= 1 && n <= MAX_QUANTITY, { error: `quantity must be 1 to ${MAX_QUANTITY}.` }),
  unitPrice: z
    .string()
    .regex(/^[0-9]{1,8}(\.[0-9]{1,2})?$/, { error: "unit_price must be a plain number with at most 2 decimals, such as 89.00." })
    .transform(Number)
    .refine((n) => n <= MAX_UNIT_PRICE, { error: `unit_price can be at most ${MAX_UNIT_PRICE}.` }),
});

export type ValidRow = z.infer<typeof ValidRowSchema>;
