import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { forTenant } from "../db/client";
import { publishEvents } from "../events/emit";
import { tenantEnvelope } from "../tenant/keys";
import { type CreatedOrder, type CreateOrderOutcome, createOrder } from "../sales/create-order";
import { toolError, withStorage } from "./errors";
import { quoteValue } from "./untrusted";
import { dateField, hiddenCharacterError, isVisibleText } from "./validation";

export const MAX_ITEMS = 20;
export const MAX_QUANTITY = 10_000;

// Strict objects: an unknown field (a price, an org_id, a customer id) is
// refused, not silently dropped, so the model learns it can't set them. Every
// limit has its own message, because a failed check reaches the model as this
// text and should say what to fix.
export const itemSchema = z.strictObject({
  product: z
    .string()
    .trim()
    .min(1, { error: "Each item needs a product name." })
    .max(200, { error: "A product name is at most 200 characters." })
    .refine(isVisibleText, hiddenCharacterError("A product name"))
    .describe("The product's exact catalog name, such as \"Cordless Drill 18V\" (case doesn't matter)."),
  quantity: z
    .number({ error: "quantity must be a whole number." })
    .int({ error: "quantity must be a whole number." })
    .min(1, { error: "quantity must be at least 1." })
    .max(MAX_QUANTITY, { error: `quantity can be at most ${MAX_QUANTITY}.` })
    .describe(`How many units, 1 to ${MAX_QUANTITY}.`),
});

export const customerSchema = z
  .string()
  .trim()
  .min(1, { error: "Give the customer's email or exact name." })
  .max(200, { error: "customer is at most 200 characters." })
  .refine(isVisibleText, hiddenCharacterError("customer"))
  .describe("The customer's email (preferred, always unique) or their exact name, as listed by list_orders or get_sales_summary.");

const inputSchema = z.strictObject({
  customer: customerSchema,
  items: z
    .array(itemSchema)
    .min(1, { error: "An order needs at least one item." })
    .max(MAX_ITEMS, { error: `An order can have at most ${MAX_ITEMS} items; split it into more than one order.` })
    .describe(`The products and quantities, 1 to ${MAX_ITEMS} items, each product listed once. Prices come from the catalog.`),
  order_date: dateField("order_date")
    .optional()
    .describe("The order's date, YYYY-MM-DD, today or earlier. Leave it out for today (UTC)."),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  order_no: z.string().describe("The new order's number, such as SO-2025-0306."),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string().describe("The customer's name, as stored."),
  lines: z
    .array(
      z.object({
        product: z.string(),
        quantity: z.number().int(),
        unit_price: z.number().describe("The catalog price copied onto this order, in US dollars."),
        line_total: z.number(),
      }),
    )
    .describe("The order's lines, in the order given."),
  total: z.number().describe("The order's total in US dollars."),
});

/** Today in UTC as YYYY-MM-DD: the Worker's clock, not the model's idea of the date. */
export const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * The one wording for a customer or product that isn't found. It is the same
 * whether the name doesn't exist or belongs to another company: row-level
 * security hides other companies' rows, so the server itself can't tell.
 */
export function notFound(outcome: Exclude<CreateOrderOutcome, { ok: true }>): string {
  switch (outcome.reason) {
    case "customer_not_found":
      return (
        `No order was created: no customer ${quoteValue(outcome.customer)} was found. ` +
        "Check the spelling or use the customer's email; get_sales_summary with group_by customer lists customer names."
      );
    case "customer_ambiguous":
      return (
        `No order was created: more than one customer is named ${quoteValue(outcome.customer)}. ` +
        `Ask the user which one, and call again with their email: ${outcome.emails.map((e) => quoteValue(e)).join(", ")}.`
      );
    case "products_not_found":
      return (
        `No order was created: no product ${outcome.products.map((p) => quoteValue(p)).join(", ")} was found. ` +
        "Use exact catalog names; get_sales_summary with group_by product lists product names."
      );
  }
}

/** The text summary of a saved order, shared with submit_draft. */
export function describeCreated(order: CreatedOrder): string {
  return [
    `Created ${order.order_no} for ${quoteValue(order.customer)} on ${order.order_date}, total ${order.total.toFixed(2)} USD:`,
    ...order.lines.map((l) => `- ${quoteValue(l.product)}: ${l.quantity} x ${l.unit_price.toFixed(2)} = ${l.line_total.toFixed(2)} USD`),
  ].join("\n");
}

/** The structured shape of a saved order (create_order and submit_draft). */
export const createdOrderSchema = outputSchema;

export function registerCreateOrder(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new sales order for the user's company: one customer and 1 to 20 products with quantities. " +
        "Use it when the user has given the customer, every product and quantity, and the order is final. " +
        "Each line is charged the product's current catalog price; prices can't be set here. " +
        "The order number (SO-YYYY-NNNN) is assigned automatically. " +
        "This saves a real order and each call creates another one, so confirm the customer, products and quantities with the user first, " +
        "and don't retry after a success. If a name isn't found, nothing is saved: fix the name and call again. " +
        "The order form from open_order_form calls this same tool when the user submits it.",
      inputSchema,
      outputSchema,
      access: "write",
      untrustedText: true,
      confirm: {
        word: "ORDER",
        describe: ({ customer, items, order_date }) =>
          `Create a real sales order for ${customer} dated ${order_date ?? "today (UTC)"}: ${items.map((item) => `${item.quantity} x ${item.product}`).join(", ")}. Each line is charged the product's current catalog price. Every confirmed call creates one more order, and an order can't be deleted here.`,
      },
      annotations: {
        // It writes, but only adds: it never changes or deletes an existing
        // order. Not idempotent: the same call twice makes two orders. It
        // touches only this company's own database.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, items, order_date }, tenant) => {
      // Rules that span fields, checked before touching the database.
      const seen = new Set<string>();
      const repeated = new Set<string>();
      for (const { product } of items) {
        const key = product.toLowerCase();
        if (seen.has(key)) repeated.add(product);
        seen.add(key);
      }
      if (repeated.size > 0) {
        return toolError(
          `No order was created: ${[...repeated].map((p) => `"${p}"`).join(", ")} is listed more than once. ` +
            "List each product once and add the quantities together.",
        );
      }

      const today = todayUtc();
      const orderDate = order_date ?? today;
      if (orderDate > today) {
        return toolError(`No order was created: the order date ${orderDate} is in the future. Use today (${today}) or an earlier date.`);
      }

      return withStorage("create_order", "Nothing was saved; try again in a moment.", async () => {
        // org_id comes only from the token, inside forTenant: the input has no field for it.
        const outcome = await forTenant(env, tenant, (db) =>
          createOrder(db, tenantEnvelope(tenant), { customer, items, orderDate }),
        );
        if (!outcome.ok) return toolError(notFound(outcome));

        // Only after the commit. It never throws: the order is saved whatever happens to the queue.
        await publishEvents(env, tenantEnvelope(tenant), outcome.eventIds);

        const { order } = outcome;
        return {
          content: [{ type: "text" as const, text: describeCreated(order) }],
          structuredContent: order,
        };
      });
    },
  );
}
