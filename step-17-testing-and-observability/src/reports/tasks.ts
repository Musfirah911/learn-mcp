import { CLIENT_CAPABILITIES_META_KEY, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { currentRole } from "../tenant/resolve";
import {
  CANCELLED_BY_ADMIN,
  CANCELLED_BY_STARTER,
  CONFIRM_STEP,
  type ReportStatusResult,
  STOPPED_UNEXPECTEDLY,
  stageInWords,
  summaryLines,
  yearsLabel,
} from "./schema";
import { withUntrustedNotice } from "../tools/untrusted";
import { type ReportView, readReport, stopReport } from "./store";
import { safeConsole } from "../observability";

/**
 * A sales report seen as an MCP task (the Tasks extension, spec 2026-07-28).
 *
 * The task ID IS the report ID, which IS the Workflow instance ID: one
 * crypto.randomUUID(), unguessable, made by the tool that starts the run.
 *
 * Nothing about a task is kept in the Worker's memory. Every tasks/get is
 * answered fresh from two places any copy of the Worker can read:
 *   - the Workflow instance's status (is it running, waiting, done, errored,
 *     terminated?), and
 *   - the run's sales_reports row in Neon, which the Workflow itself writes:
 *     who started it, in which company, its business status, step, reason and
 *     summary.
 * The row is needed because an instance can't say who owns it (status()
 * doesn't return the params), and Workflows keeps finished instances for only
 * a few days, while the row is the permanent record.
 */

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** How often a client should ask while a report is being built, and while it waits for a person. */
export const POLL_WHILE_BUILDING_MS = 5_000;
export const POLL_WHILE_ASKING_MS = 15_000;
export const POLL_WHILE_WAITING_MS = 60_000;

/**
 * Reports are kept in Neon for good, so a task never expires on our side.
 * `null` is the spec's "unlimited".
 */
export const TASK_TTL_MS = null;

/**
 * The one answer for a task ID the caller can't see: another company's, one
 * a colleague started (for a regular member), one that doesn't exist, or one
 * that isn't even a valid ID. The same words every time, so the answer can't
 * be used to probe which IDs exist.
 */
export const TASK_NOT_FOUND =
  "We couldn't find that report. It may be one you can't see, or the ID may be wrong. Start a new report or check your most recent one.";

/** Asked of a client that calls a task method without saying it supports tasks. */
export const TASKS_NOT_DECLARED =
  "This app can't follow long-running jobs, so there is nothing to show here. Use get_report_status instead.";

const DeclaredCapabilities = z.looseObject({
  [CLIENT_CAPABILITIES_META_KEY]: z.looseObject({ extensions: z.record(z.string(), z.unknown()).optional() }).optional(),
});

/**
 * True when this request's client declared the Tasks extension. The spec
 * decides per request: a server must never hand a task to a client that
 * didn't declare it on that same request.
 */
export function clientSupportsTasks(ctx: { mcpReq?: { envelope?: unknown } }): boolean {
  const parsed = DeclaredCapabilities.safeParse(ctx.mcpReq?.envelope ?? {});
  return parsed.success && parsed.data[CLIENT_CAPABILITIES_META_KEY]?.extensions?.[TASKS_EXTENSION] !== undefined;
}

/**
 * What the caller wants to do with the task:
 *   manage  look at it (tasks/get) or cancel it (tasks/cancel): the person who
 *           started it, or the company's admin.
 *   answer  answer its question (tasks/update): only the person who started
 *           it. The question is theirs to decide, so an admin may not.
 */
export type TaskAccess = "manage" | "answer";

/**
 * The run behind a task ID, if the caller may do this to it, else null.
 *
 *   1. The ID must be a UUID.
 *   2. The row must be in the caller's company: readReport runs inside
 *      forTenant (row-level security) and filters by org_id itself.
 *   3. The caller must have started it, or, for "manage" only, be the
 *      company's admin. The role is the one re-read from D1 for this request.
 *
 * Every "no" is the same null, so callers answer them all with TASK_NOT_FOUND.
 * Only after this returns a run may the ID reach env.SALES_REPORT: instance
 * IDs are global to the Worker, so an unchecked ID must never get there.
 */
export async function loadOwnedReport(env: Env, tenant: TenantContext, taskId: string, access: TaskAccess): Promise<ReportView | null> {
  if (!z.uuid().safeParse(taskId).success) return null;
  const report = await forTenant(env, tenant, (db) => readReport(db, tenant.orgId, tenant.userId, taskId));
  if (!report) return null;
  if (report.createdBy === tenant.userId) return report;
  return access === "manage" && tenant.role === "admin" ? report : null;
}

/** True while the run's row says it is still going, so it can still be cancelled. */
export const isOpen = (report: ReportView): boolean => report.status === "running" || report.status === "awaiting_approval";

/** Said when the caller lost the right to cancel between the start of the request and the change (SECURITY.md R11). */
export const CANCEL_NOT_ALLOWED =
  "You are no longer allowed to cancel this report (you may have been removed from the company, or your role changed), so nothing was changed.";

/** Said when the person answering a report's question is no longer a member of the company. */
export const ANSWER_NOT_ALLOWED =
  "You are no longer a member of this company, so your answer wasn't passed on. Nothing was changed.";

/** Said when the row couldn't be updated, so nothing was cancelled and the run may still be going. */
export const CANCEL_FAILED = "Something went wrong while cancelling the report, so it may still be running. Please try cancelling again in a moment.";

/**
 * Stops a run that is still going: the one rule behind tasks/cancel and the
 * cancel_sales_report tool. The caller has already found the run with
 * loadOwnedReport(..., "manage"), so only the starter or a company admin gets here.
 * Returns false, changing nothing, when the run had already ended.
 *
 *   1. The row first, with the reason, so every later step of the run stops by itself even if
 *      the next action fails. stopReport changes only a run that is still going. A failure here
 *      is thrown: nothing was cancelled.
 *   2. Then the Workflow instance is terminated. If that fails the report is already cancelled in
 *      the row, which is what the person sees; the run ends at its next step. Only logged.
 *
 * Before the row is changed, the caller's membership and role are read from D1 again: the guard read
 * them when the request began, and a person removed or demoted since then must not stop someone
 * else's report. Returns "not_allowed", changing nothing, when they no longer may.
 *
 * `logAs` names the caller in the log line ({ method } or { tool }), never the report's data.
 */
export async function cancelOpenReport(
  env: Env,
  tenant: TenantContext,
  report: ReportView,
  logAs: Record<string, string>,
): Promise<boolean | "not_allowed"> {
  if (!isOpen(report)) return false;
  const role = await currentRole(env.AUTH_DB, tenant.userId, tenant.orgId);
  if (role === null || (report.createdBy !== tenant.userId && role !== "admin")) return "not_allowed";
  const reason = report.createdBy === tenant.userId ? CANCELLED_BY_STARTER : CANCELLED_BY_ADMIN;
  await forTenant(env, tenant, (db) => stopReport(db, tenant.orgId, report.reportId, "refused", reason, null));
  try {
    await (await env.SALES_REPORT.get(report.reportId)).terminate();
  } catch (error) {
    safeConsole.error(JSON.stringify({ ...logAs, event: "terminate_failed", code: errorCode(error) }));
  }
  return true;
}

/**
 * True while the run is asking its question and no answer has been taken.
 * Decided from the row alone: the run writes CONFIRM_STEP when it starts to
 * ask, and tasks/update moves the row on (claimConfirmation) as soon as it
 * takes an answer, so a poll right after an answer is not offered the question
 * again. The Workflow instance's own status can't say this: it reads "running"
 * and "waiting" differently here and in production.
 */
export function waitingForAnswer(report: ReportView): boolean {
  return report.status === "running" && report.currentStep === CONFIRM_STEP;
}

/** The key of the one question a report asks. Unique for the task's whole life, as the spec requires. */
export const confirmationKey = (reportId: string): string => `confirm-${reportId}`;

const wholeNumber = new Intl.NumberFormat("en-US");

/**
 * The question, as an elicitation form: how big the report is, and a yes or no.
 * `orders` is counted when the question is read (an indexed count), never
 * stored; null if the count couldn't be made, which the message says without a number.
 */
export function confirmationRequest(report: ReportView, orders: number | null) {
  const size = orders === null ? "a large number of orders" : `${wholeNumber.format(orders)} orders`;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This report covers ${yearsLabel(report.year, report.endYear)}: ${size}. Build it? It takes a few minutes, and a company admin has to approve it before it is published.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: "Yes builds the report. No cancels it, and nothing is built." },
        },
        required: ["confirm"],
      },
    },
  };
}

/** The Workflow instance's status, or null if Workflows no longer has it (or can't be reached right now). */
export async function instanceStatus(env: Env, reportId: string): Promise<InstanceStatus["status"] | null> {
  try {
    return (await (await env.SALES_REPORT.get(reportId)).status()).status;
  } catch {
    return null;
  }
}

/**
 * A run as get_report_status and cancel_sales_report report it: the same reading a
 * task gets, so the progress and every reason match. A run that Neon shows as going,
 * but Workflows says has crashed or was terminated, is reported as what it is:
 * failed, or cancelled (stored as refused), with the same plain reason.
 * Only call it for a run already found in the caller's own company.
 */
export async function reportStatusOf(env: Env, report: ReportView): Promise<{ status: ReportStatusResult; task: TaskState }> {
  const open = isOpen(report);
  const task = taskState(report, open ? await instanceStatus(env, report.reportId) : null);
  const ended = open && (task.status === "failed" || task.status === "cancelled");
  const state: ReportStatusResult["state"] = ended ? (task.status === "failed" ? "failed" : "refused") : report.status;
  const status: ReportStatusResult = {
    report_id: report.reportId,
    year: report.year,
    end_year: report.endYear,
    started_at: report.startedAt,
    state,
    step: report.currentStep,
    finished: state !== "running" && state !== "awaiting_approval",
    reason: ended ? task.statusMessage : report.statusReason,
    published_at: report.publishedAt,
    summary: report.summary,
    // The same words and pace a task shows, so the status card and a Tasks client agree.
    task_status: task.status,
    message: task.statusMessage,
    poll_interval_ms: "pollIntervalMs" in task ? task.pollIntervalMs : null,
  };
  return { status, task };
}

/** A task's state, without the fields every task carries (ID, times, TTL). */
export type TaskState =
  | { status: "working"; statusMessage: string; pollIntervalMs: number }
  | { status: "input_required"; statusMessage: string; pollIntervalMs: number; inputRequests: Record<string, ReturnType<typeof confirmationRequest>> }
  | { status: "completed"; statusMessage: string; result: CallToolResult }
  | { status: "failed"; statusMessage: string; error: { code: number; message: string } }
  | { status: "cancelled"; statusMessage: string };

/** What a cancelled report says when nobody recorded a reason. */
export const CANCELLED = "This report was cancelled, so nothing was built or published.";

/** JSON-RPC "internal error": the code the spec's examples use for a task that failed while running. */
const INTERNAL_ERROR = -32603;

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const failed = (reason: string): TaskState => ({
  status: "failed",
  statusMessage: reason,
  error: { code: INTERNAL_ERROR, message: reason },
});

/** The published report as a tool result: a few lines of text, and the figures as structured content. */
function publishedResult(report: ReportView): CallToolResult {
  const lines = [
    `Report ${report.reportId} for ${yearsLabel(report.year, report.endYear)} was published${report.publishedAt ? ` at ${report.publishedAt}` : ""}.`,
    ...(report.summary ? summaryLines(report.summary) : []),
  ];
  // tasks/get doesn't go through registerTenantTool, so the notice that the names in the summary were typed by
  // outsiders is added here, the same way (SECURITY.md R3).
  return withUntrustedNotice({
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      report_id: report.reportId,
      year: report.year,
      ...(report.endYear ? { end_year: report.endYear } : {}),
      published_at: report.publishedAt,
      summary: report.summary,
    },
  });
}

/**
 * The task status for a run: a pure function of the row and the instance's
 * status, so test/task-mapping.test.ts can check every case without a Workflow.
 *
 * Cancellation is stored in the row as `refused` with its own reason (0014's
 * CHECK has no `cancelled`, and only an additive migration is allowed), so
 * refused, and expired, read as `cancelled` here: a run that was stopped on
 * purpose, not one that broke.
 *
 * `orders` is the size of the report, for the question a run asks before
 * it builds a report over several years (see confirmationRequest).
 */
export function taskState(report: ReportView, instance: InstanceStatus["status"] | null, orders: number | null = null): TaskState {
  // The instance was terminated: cancelled, with the row's reason if one was recorded first.
  if (instance === "terminated") {
    return { status: "cancelled", statusMessage: report.statusReason ?? CANCELLED };
  }

  switch (report.status) {
    case "published":
      return { status: "completed", statusMessage: "The report is published.", result: publishedResult(report) };
    case "refused":
    case "expired":
      return { status: "cancelled", statusMessage: report.statusReason ?? CANCELLED };
    case "failed":
      return failed(report.statusReason ?? STOPPED_UNEXPECTEDLY);
    case "running":
    case "awaiting_approval":
      // The row says the run is still going. If Workflows says it has stopped
      // for good, it crashed without recording why.
      if (instance === "errored" || instance === "complete") return failed(STOPPED_UNEXPECTEDLY);
      if (waitingForAnswer(report)) {
        return {
          status: "input_required",
          statusMessage: "The report is waiting for you to confirm that it should be built.",
          pollIntervalMs: POLL_WHILE_ASKING_MS,
          inputRequests: { [confirmationKey(report.reportId)]: confirmationRequest(report, orders) },
        };
      }
      if (report.status === "awaiting_approval") {
        return {
          status: "working",
          statusMessage: "The report is built and is waiting for a company admin to approve it. It is not published yet.",
          pollIntervalMs: POLL_WHILE_WAITING_MS,
        };
      }
      return { status: "working", statusMessage: `${capitalize(stageInWords(report.currentStep))}.`, pollIntervalMs: POLL_WHILE_BUILDING_MS };
  }
}

/** The fields every task carries, around a TaskState. */
export function taskFields(report: ReportView, state: TaskState, now: Date) {
  const open = state.status === "working" || state.status === "input_required";
  return {
    taskId: report.reportId,
    ...state,
    createdAt: report.startedAt,
    // The row has no "last changed" time. An open task is re-read on every
    // request, so "now" is when this answer was true; a finished one last
    // changed when it was published (or, failing that, when it started).
    lastUpdatedAt: open ? now.toISOString() : (report.publishedAt ?? report.startedAt),
    ttlMs: TASK_TTL_MS,
  };
}
