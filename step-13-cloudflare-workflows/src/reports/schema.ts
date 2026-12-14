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
