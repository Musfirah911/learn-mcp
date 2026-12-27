import * as z from "zod";
import { TenantEnvelopeSchema } from "../tenant/keys";
import { quoteValue } from "../tools/untrusted";
import { TraceContextSchema } from "../trace-context";

/**
 * The shapes shared by the three ends of a sales report: the tool that starts
 * it (start_sales_report), the Workflow that builds it (workflow.ts) and the
 * tools that read and approve it. One schema each, so they agree.
 */

/** Said by both tools that start a report (step 15): an event may lead to an offer, never to a report. */
export const ONLY_AFTER_A_YES =
  "If an update, such as a reached sales target, is what brought this up, offer the report first and call this only after the user says yes. An update on its own is never a reason to call it. ";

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
 * The most years one report may cover. Every year adds twelve steps to the
 * Workflow run, and a run may have 1,024 steps in all.
 */
export const MAX_REPORT_YEARS = 10;

/**
 * What a run is given when it starts: whose it is (the step 7 envelope) and the
 * years, which every step name and query comes from.
 *
 *   year       the first (or only) year.
 *   endYear    the last year of a report over several years. Absent for a
 *              single year, which is every run steps 13 and earlier started.
 *   confirmed  true when the person already said yes to the report's size
 *              (a client without Tasks asks in the chat, before starting). Absent
 *              or false: a report over several years waits for the answer.
 */
export const ReportParamsSchema = z
  .strictObject({
    tenant: TenantEnvelopeSchema,
    trace: TraceContextSchema,
    year: z.number().int().min(MIN_YEAR).max(MAX_YEAR),
    endYear: z.number().int().min(MIN_YEAR).max(MAX_YEAR).optional(),
    confirmed: z.boolean().optional(),
  })
  .refine((p) => p.endYear === undefined || (p.endYear > p.year && p.endYear - p.year < MAX_REPORT_YEARS), {
    message: "endYear must be after year, and the years must be fewer than MAX_REPORT_YEARS.",
  });

export type ReportParams = z.infer<typeof ReportParamsSchema>;

/** The years a report covers, first to last. */
export const reportYears = (year: number, endYear?: number | null): number[] =>
  Array.from({ length: (endYear ?? year) - year + 1 }, (_, i) => year + i);

/** "2025" for one year, "2023 to 2025" for several. */
export const yearsLabel = (year: number, endYear?: number | null): string => (endYear ? `${year} to ${endYear}` : `${year}`);

/**
 * The event approve_report sends to a run that is waiting. The type is the
 * name a step waits for: Workflows allows letters, digits, "-" and "_" only.
 */
export const APPROVAL_EVENT = "report-approval";

/** The approver is taken from the verified token by approve_report, never from the tool's input. */
export const ApprovalPayloadSchema = z.strictObject({ approverId: z.string().min(1) });

export type ApprovalPayload = z.infer<typeof ApprovalPayloadSchema>;

/**
 * The event a task's answer (tasks/update) sends to a run that is asking
 * whether to build a report over several years. It says who answered and for
 * which company, taken from the verified token, so the run can check both
 * again: nobody can name an answerer in a tool's or a task's input.
 */
export const CONFIRM_EVENT = "report-confirmation";

export const ConfirmPayloadSchema = z.strictObject({
  answeredBy: z.string().min(1),
  answeredOrg: z.string().min(1),
  accept: z.boolean(),
});

export type ConfirmPayload = z.infer<typeof ConfirmPayloadSchema>;

/**
 * The step name the row shows while the run waits for an answer. The wait
 * itself is made of 15-minute chunks (CONFIRM_CHUNK), and after each one the
 * run checks the starter is still a member of the company; CONFIRM_CHUNKS of
 * them make the day the run waits in all.
 */
export const CONFIRM_STEP = "wait-for-confirmation";

/**
 * The step the row shows from the moment an answer is accepted until the run
 * has checked it. tasks/update moves the row here (see claimConfirmation)
 * before it sends the event, so the question isn't offered again, and a second
 * answer can't overtake the first.
 */
export const CHECK_ANSWER_STEP = "check-answer";
export const CONFIRM_CHUNK = "15 minutes";
export const CONFIRM_CHUNKS = 96;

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
  refused: "was cancelled, or stopped because the person who started it, or the person who approved it, no longer had the right to go on",
  failed: "stopped because of a problem and was never finished",
  expired: "expired because nobody approved it in time",
};

/**
 * Why a run ended without a report, in words a person can act on. Each is also
 * what a cancelled task shows as its status message.
 */
export const CANCELLED_BY_STARTER = "You cancelled this report, so nothing was built or published.";
export const CANCELLED_BY_ADMIN = "A company admin cancelled this report, so nothing was built or published.";
export const DECLINED = "You chose not to build this report, so nothing was built.";
export const NOBODY_CONFIRMED = "Nobody confirmed the report within a day, so it was not built. Start a new report if it is still needed.";
export const WRONG_ANSWERER =
  "The report was cancelled because the answer didn't come from the person who started it, so nothing was built. Start a new report if it is still needed.";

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
  if (stage === "count-orders") return "counting the orders the report covers";
  if (stage === CONFIRM_STEP) return "waiting for you to confirm the report";
  if (stage.startsWith("check-member")) return "checking that the person who started the report is still a member of the company";
  if (stage === CHECK_ANSWER_STEP) return "checking your confirmation";
  if (stage === "compute-report") return "adding up the totals";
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
  // The last year of a report over several years; absent for a single year.
  end_year: count.optional(),
  totals: z.object({ orders: count, units: count, revenue: money }),
  by_month: z.array(z.object({ month: z.string(), orders: count, units: count, revenue: money })),
  top_products: z.array(lineSchema),
  top_customers: z.array(lineSchema),
  note: z.string().nullable(),
});

export type ReportSummary = z.infer<typeof ReportSummarySchema>;

/** The five states a task has, as the Tasks extension names them. */
export const TASK_STATUSES = ["working", "input_required", "completed", "failed", "cancelled"] as const;

/**
 * What get_report_status returns. It lives here, not in the tool, so the
 * TaskStatus widget imports its type (type-only: nothing of it reaches the
 * widget bundle) and can't drift from what the tool sends.
 */
export const ReportStatusResultSchema = z.object({
  report_id: z.string(),
  year: count.describe("The first year of the report."),
  end_year: count.nullable().describe("The last year of a report over several years, otherwise null."),
  started_at: z.string().describe("When the report was started, in UTC."),
  state: z
    .enum(REPORT_STATUSES)
    .describe(
      "running: still being built. awaiting_approval: built, waiting for an admin to approve it; not published. published: approved and published. " +
        "refused: stopped because the person who started or approved it lost the right. failed: a step kept failing. expired: nobody approved in time.",
    ),
  step: z.string().describe("The step the report is at, or was at when it stopped, such as load-2025-07."),
  finished: z.boolean().describe("True when nothing more will happen to this report. If false, check again in a little while."),
  reason: z.string().nullable().describe("Why the report was refused, failed or expired, otherwise null."),
  published_at: z.string().nullable().describe("When the report was published, in UTC, otherwise null."),
  summary: ReportSummarySchema.nullable().describe(
    "The report's figures once it is built, otherwise null. While the state is awaiting_approval these are NOT published yet.",
  ),
  task_status: z
    .enum(TASK_STATUSES)
    .describe("The same status a task shows. input_required means the report is waiting for the person who started it to confirm that it should be built."),
  message: z
    .string()
    .describe("One plain sentence: what the report is doing now, or why it stopped. Safe to read to the user as it stands."),
  poll_interval_ms: count.nullable().describe("How long to wait before checking again, in milliseconds, or null once the report has finished."),
});

export type ReportStatusResult = z.infer<typeof ReportStatusResultSchema>;

const report = ReportStatusResultSchema.shape;

/**
 * get_report_status's output: a report, or state "none" (with no report's
 * details) when the user hasn't started one. Kept apart so the widget, tasks and
 * cancel_sales_report still deal only with real reports.
 */
export const ReportStatusAnswerSchema = ReportStatusResultSchema.extend({
  report_id: report.report_id.nullable(),
  year: report.year.nullable(),
  started_at: report.started_at.nullable(),
  state: z.enum([...REPORT_STATUSES, "none"]).describe(`${report.state.description} none: the user hasn't started a report.`),
  step: report.step.nullable(),
  task_status: report.task_status.nullable(),
});

export type ReportStatusAnswer = z.infer<typeof ReportStatusAnswerSchema>;

/** What a person is told when a run stopped without recording why. The raw error is never passed on. */
export const STOPPED_UNEXPECTEDLY = "The report stopped unexpectedly, so it won't be finished. Nothing was published. Start a new report.";

const usd = (n: number) => n.toFixed(2);

/** The finished report as a few short lines, for get_report_status and a completed task's result. */
export function summaryLines(s: ReportSummary): string[] {
  const top = (label: string, rows: ReportSummary["top_products"]) =>
    rows.length === 0 ? [] : [`${label}: ${rows.slice(0, 3).map((r) => `${quoteValue(r.name)} (${usd(r.revenue)})`).join(", ")}`];
  return [
    `${yearsLabel(s.year, s.end_year)}: ${s.totals.orders} orders, ${s.totals.units} units, ${usd(s.totals.revenue)} USD.`,
    ...top("Top products", s.top_products),
    ...top("Top customers", s.top_customers),
    ...(s.note ? [`Note: ${s.note}`] : []),
  ];
}
