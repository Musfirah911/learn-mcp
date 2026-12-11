// Type-only imports: they vanish at build time, so no Zod or server code enters a bundle.
import type { SalesSummary } from "../../src/sales/orders.ts";

export type { OrderPage } from "../../src/sales/orders.ts";
export type { CreatedOrder } from "../../src/sales/create-order.ts";
export type { OrderFormChoices } from "../../src/sales/order-form.ts";

/** get_sales_summary's structuredContent. */
export type SalesSummaryResult = SalesSummary & {
  group_by: "month" | "product" | "customer";
  from: string | null;
  to: string | null;
};

/** The text of a tool result, for the fallback and for error messages. */
export function textOf(result: { content?: { type: string; text?: string }[] }): string {
  return (result.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();
}
