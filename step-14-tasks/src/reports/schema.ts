import * as z from "zod";
import { TenantEnvelopeSchema } from "../tenant/keys";

/**
 * The shapes shared by the three ends of a sales report: the tool that starts
 * it (start_sales_report), the Workflow that builds it (workflow.ts) and the
 * tools that read and approve it. One schema each, so they agree.
 */

/** The years a report may cover. */
export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;

/**
 * The last full calendar year, in UTC: the year before the current one. It is
 * the year a report covers when the caller names none.
 *
 * Only the code that STARTS a run calls this (start_sales_report), and it
 * passes the result in the params. The Workflow never reads a clock to choose
 * the year: its step names are built from the year ("load-2025-07"), so the
 * year must be the same on every replay, and "now" changes at New Year.
 */
export const lastFullYear = (now: Date): number => now.getUTCFullYear() - 1;

/**
 * What a run is given when it starts: whose it is (the step 7 envelope) and the
 * year, which every step name and query comes from.
 */
export const ReportParamsSchema = z.strictObject({
  tenant: TenantEnvelopeSchema,
  year: z.number().int().min(MIN_YEAR).max(MAX_YEAR),
});

export type ReportParams = z.infer<typeof ReportParamsSchema>;

/**
 * The event approve_report sends to a run that is waiting. The type is the
 * name a step waits for: Workflows allows letters, digits, "-" and "_" only.
 */
export const APPROVAL_EVENT = "report-approval";

/** The approver is taken from the verified token by approve_report, never from the tool's input. */
export const ApprovalPayloadSchema = z.strictObject({ approverId: z.string().min(1) });

export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

/** How long a finished report waits for an approval before the run gives up. */
export const APPROVAL_TIMEOUT = "3 days";

/** How many times a run checks for step 12 imports still running before it builds the report anyway. */
export const IMPORT_CHECKS = 5;

export const REPORT_STATUSES = ["running", "awaiting_approval", "published", "refused", "failed", "expired"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/**
 * Each status as a phrase that follows "That report", for messages a person
 * reads. The status codes themselves ("refused", "awaiting_approval") never
 * appear in a message.
 */
export const STATUS_IN_WORDS: Record<ReportStatus, string> = {
  running: "is still being built",
  awaiting_approval: "is built and waiting for an admin to approve it",
  published: "was already published",
  refused: "was stopped because the person who started it, or the person who approved it, no longer had the right to publish it",
  failed: "stopped because of a problem and was never finished",
  expired: "expired because nobody approved it in time",
};

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * Where a run was, as words a person understands, for a failure message. The
 * internal step names ("load-2025-07") are for the logs and the status
 * tool's `step` field, not for a message.
 */
export function stageInWords(stage: string): string {
  const load = /^load-(\d{4})-(\d{2})$/.exec(stage);
  if (load) return `gathering the figures for ${MONTH_NAMES[Number(load[2]) - 1] ?? "one of the months"} ${load[1]}`;
  if (stage.startsWith("check-imports") || stage.startsWith("wait-for-imports")) return "checking for order imports still in progress";
  if (stage === "compute-report") return "adding up the year's totals";
  if (stage === "wait-for-approval") return "waiting for approval";
  if (stage === "publish-report") return "publishing the report";
  return "building the report";
}

const money = z.number();
const count = z.number().int();

const lineSchema = z.object({ name: z.string(), orders: count, units: count, revenue: money });

/** The finished report: a few KB however many orders the year had. */
export const ReportSummarySchema = z.object({
  year: count,
  totals: z.object({ orders: count, units: count, revenue: money }),
  by_month: z.array(z.object({ month: z.string(), orders: count, units: count, revenue: money })),
  top_products: z.array(lineSchema),
  top_customers: z.array(lineSchema),
  note: z.string().nullable(),
});

export type ReportSummary = z.infer<typeof ReportSummarySchema>;

/** What a person is told when a run stopped without recording why. The raw error is never passed on. */
export const STOPPED_UNEXPECTEDLY = "The report stopped unexpectedly, so it won't be finished. Nothing was published. Start a new report.";

const usd = (n: number) => n.toFixed(2);

/** The finished report as a few short lines, for get_report_status and a completed task's result. */
export function summaryLines(s: ReportSummary): string[] {
  const top = (label: string, rows: ReportSummary["top_products"]) =>
    rows.length === 0 ? [] : [`${label}: ${rows.slice(0, 3).map((r) => `${r.name} (${usd(r.revenue)})`).join(", ")}`];
  return [
    `${s.year}: ${s.totals.orders} orders, ${s.totals.units} units, ${usd(s.totals.revenue)} USD.`,
    ...top("Top products", s.top_products),
    ...top("Top customers", s.top_customers),
    ...(s.note ? [`Note: ${s.note}`] : []),
  ];
}
