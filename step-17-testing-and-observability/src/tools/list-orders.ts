import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { forTenant } from "../db/client";
import { decodeCursor, listOrders } from "../sales/orders";
import { ORDERS_TABLE_URI } from "../widgets/resources";
import { toolError, withStorage } from "./errors";
import { fromSchema, periodText, toSchema } from "./sales-inputs";
import { quoteValue } from "./untrusted";
import { text } from "./validation";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

// Filters are plain values; there is no company field (the company is the
// one in the verified token) and nothing that could carry SQL.
const inputSchema = z.strictObject({
  from: fromSchema,
  to: toSchema,
  customer: text("customer", 100)
    .optional()
    .describe("Only orders from customers whose name or email contains this text (case doesn't matter), such as \"al-noor\"."),
  product: text("product", 100)
    .optional()
    .describe("Only orders that include a product whose name contains this text, such as \"drill\". Order totals still cover the whole order."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`How many orders per page. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}.`),
  // A cursor is base64url text the server made, so any other character means it was typed or tampered with.
  cursor: z
    .string()
    .min(1, { error: "The page marker is empty. Call list_orders without one to get the first page." })
    .max(400, { error: "That page marker isn't one Stockroom gave out. Use the one from the last list_orders reply exactly." })
    .regex(/^[A-Za-z0-9_-]+={0,2}$/, { error: "That page marker isn't one Stockroom gave out. Use the one from the last list_orders reply exactly." })
    .optional()
    .describe("To get the next page, the nextCursor from the previous call, with the same filters. Leave it out for the first page."),
});

const outputSchema = z.object({
  orders: z
    .array(
      z.object({
        order_no: z.string().describe("The order number people quote, such as SO-2025-0042."),
        order_date: z.string().describe("YYYY-MM-DD."),
        customer: z.string(),
        lines: z.number().int().describe("How many products are on the order."),
        total: z.number().describe("The whole order's value in US dollars."),
      }),
    )
    .describe("This page of orders, newest first."),
  nextCursor: z.string().nullable().describe("Pass as cursor to get the next page; null when this is the last page."),
  matching: z
    .object({
      orders: z.number().int(),
      revenue: z.number(),
    })
    .describe("How many orders match the filters across all pages, and their total value in US dollars."),
});

export function registerListOrders(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Shows the user's company's individual orders as an interactive TABLE with Previous and Next paging (in hosts that support it), newest first, with each order's number, date, customer, " +
        "number of lines and total. Filter by a date range, part of a customer's name or email, or part of a product name. " +
        "Every reply also gives how many orders match in all and their total value, so don't page through everything just to count. " +
        "If nextCursor is not null, call again with it (and the same filters) for the next page; only do that if the user wants more. " +
        "Pick this when the user wants to SEE or look up orders: \"show me recent orders\", \"orders from Al-Noor\", \"what did we sell last week\". " +
        "For totals by month, product or customer use get_sales_summary; for rankings and other fixed questions use answer_business_question.",
      inputSchema,
      outputSchema,
      ui: { resourceUri: ORDERS_TABLE_URI },
      access: "read",
      untrustedText: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ from, to, customer, product, limit, cursor }, tenant) => {
      if (from && to && from > to) {
        return toolError(`The date range is backwards: the start date ${from} is after the end date ${to}. Swap them and try again.`);
      }
      const after = cursor === undefined ? null : decodeCursor(cursor, tenant);
      // The same answer for a cursor that is broken and one made for another
      // company or user, so the reply can't reveal whose a cursor was.
      if (cursor !== undefined && after === null) {
        return toolError("That page marker isn't valid. Call list_orders again without it to start from the first page.");
      }

      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      const pageSize = limit ?? DEFAULT_LIMIT;

      return withStorage("list_orders", "Try again in a moment.", async () => {
        const page = await forTenant(env, tenant, (db) => listOrders(db, tenant, filters, pageSize, after));

        const described = [
          periodText(filters.from, filters.to),
          ...(customer ? [`customer contains "${customer}"`] : []),
          ...(product ? [`product contains "${product}"`] : []),
        ].join(", ");
        const heading = `Orders, ${described}: ${page.matching.orders} match, worth ${page.matching.revenue.toFixed(2)} USD in all.`;

        const text =
          page.orders.length === 0
            ? `${heading} ${cursor ? "No more orders on this page." : "Try a wider date range or fewer filters."}`
            : [
                heading,
                // A customer's name was typed by someone outside Stockroom: quoted, so it reads as a value.
                ...page.orders.map((o) => `- ${o.order_no}, ${o.order_date}, ${quoteValue(o.customer)}, ${o.lines} lines, ${o.total.toFixed(2)} USD`),
                page.nextCursor ? `More orders: call again with cursor "${page.nextCursor}".` : "That is the last page.",
              ].join("\n");

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: page,
        };
      });
    },
  );
}
