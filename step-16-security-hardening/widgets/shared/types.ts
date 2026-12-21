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

// get_report_status's structuredContent: the schema lives with the tool's other report code.
export type { ReportStatusResult, ReportSummary } from "../../src/reports/schema.ts";

/** generate_sales_report's structuredContent: a report that has started. (A report that needs a yes is asked by the server before it starts, so it never arrives as a result.) */
export type ReportStarted = {
  report_id?: string;
  year: number;
  end_year: number | null;
  status: "running";
};
