import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { forTenant } from "../db/client";
import { SUMMARY_GROUPS, salesSummary } from "../sales/orders";
import { SALES_CHART_URI } from "../widgets/resources";
import { rowsAsText } from "../sales/questions";
import { toolError, withStorage } from "./errors";
import { fromSchema, periodText, rowSchema, toSchema } from "./sales-inputs";

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 25;

const inputSchema = z.strictObject({
  group_by: z
    .enum(SUMMARY_GROUPS)
    .describe("How to group the sales: by month (the latest months, oldest first), by product or by customer (highest revenue first)."),
  from: fromSchema,
  to: toSchema,
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`The most rows to return. Default ${DEFAULT_LIMIT}, at most ${MAX_LIMIT}. The totals always cover every row.`),
});

const outputSchema = z.object({
  group_by: z.enum(SUMMARY_GROUPS),
  from: z.string().nullable().describe("First day counted, or null for the first order."),
  to: z.string().nullable().describe("Last day counted, or null for the latest order."),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(rowSchema).describe("One row per month, product or customer, with orders, units and revenue."),
  groups: z.number().int().describe("How many months, products or customers there were in all."),
  truncated: z.boolean().describe("True if there were more rows than were returned."),
  totals: z
    .object({ orders: z.number().int(), units: z.number().int(), revenue: z.number() })
    .describe("The whole period's totals, each order counted once, whatever the limit."),
});

export function registerGetSalesSummary(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals the user's company's sales (orders, units and revenue in US dollars) grouped by month, product or customer, " +
        "shown to the user as a bar CHART with the same numbers in a table (in hosts that support it), " +
        "over an optional date range, plus the period's overall totals. Use it for questions like \"how did sales go each month this quarter\" " +
        "or \"which customers bought the most since March\". " +
        "Pick this when the user asks how sales are doing, wants a trend, a comparison or a breakdown: \"chart sales by month\", \"top customers this year\", \"which products sell best\". " +
        "This is the tool for totals by month, product or customer, including the top customers and best-selling products. For individual orders use list_orders; for other fixed questions (categories, cities, price changes) use answer_business_question.",
      inputSchema,
      outputSchema,
      ui: { resourceUri: SALES_CHART_URI },
      access: "read",
      untrustedText: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ group_by, from, to, limit }, tenant) => {
      if (from && to && from > to) {
        return toolError(`The date range is backwards: the start date ${from} is after the end date ${to}. Swap them and try again.`);
      }
      const period = { from: from ?? null, to: to ?? null };

      return withStorage("get_sales_summary", "Try again in a moment.", async () => {
        const summary = await forTenant(env, tenant, (db) =>
          salesSummary(db, tenant.orgId, group_by, period.from, period.to, limit ?? DEFAULT_LIMIT),
        );

        const { totals } = summary;
        const heading =
          `Sales by ${group_by}, ${periodText(period.from, period.to)}: ` +
          `${totals.orders} orders, ${totals.units} units, ${totals.revenue.toFixed(2)} USD.`;
        const text =
          summary.rows.length === 0
            ? `${heading} No sales in this period; try a wider date range.`
            : [
                heading,
                ...rowsAsText(summary.columns, summary.rows),
                ...(summary.truncated ? [`Showing ${summary.rows.length} of ${summary.groups}; raise limit to see more.`] : []),
              ].join("\n");

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { group_by, ...period, ...summary },
        };
      });
    },
  );
}
