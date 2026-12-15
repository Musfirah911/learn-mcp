import { CLIENT_CAPABILITIES_META_KEY, type CallToolResult } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import type { TenantContext } from "../tenant/context";
import { STOPPED_UNEXPECTEDLY, stageInWords, summaryLines } from "./schema";
import { type ReportView, readReport } from "./store";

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
  "This app didn't say it can follow background tasks, so there is nothing to check here. Use the report status check instead.";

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
 * The run behind a task ID, if the caller may see it, else null.
 *
 *   1. The ID must be a UUID.
 *   2. The row must be in the caller's company: readReport runs inside
 *      forTenant (row-level security) and filters by org_id itself.
 *   3. The caller must have started it, or be the company's admin.
 *
 * Every "no" is the same null, so callers answer them all with TASK_NOT_FOUND.
 * Only after this returns a run may the ID reach env.SALES_REPORT: instance
 * IDs are global to the Worker, so an unchecked ID must never get there.
 */
export async function loadOwnedReport(env: Env, tenant: TenantContext, taskId: string): Promise<ReportView | null> {
  if (!z.uuid().safeParse(taskId).success) return null;
  const report = await forTenant(env, tenant, (db) => readReport(db, tenant.orgId, tenant.userId, taskId));
  if (!report) return null;
  if (report.createdBy !== tenant.userId && tenant.role !== "admin") return null;
  return report;
}

/** The Workflow instance's status, or null if Workflows no longer has it (or can't be reached right now). */
export async function instanceStatus(env: Env, reportId: string): Promise<InstanceStatus["status"] | null> {
  try {
    return (await (await env.SALES_REPORT.get(reportId)).status()).status;
  } catch {
    return null;
  }
}

/** A task's state, without the fields every task carries (ID, times, TTL). */
export type TaskState =
  | { status: "working"; statusMessage: string; pollIntervalMs: number }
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
    `Report ${report.reportId} for ${report.year} was published${report.publishedAt ? ` at ${report.publishedAt}` : ""}.`,
    ...(report.summary ? summaryLines(report.summary) : []),
  ];
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: {
      report_id: report.reportId,
      year: report.year,
      published_at: report.publishedAt,
      summary: report.summary,
    },
  };
}

/**
 * The task status for a run: a pure function of the row and the instance's
 * status, so test/task-mapping.test.ts can check every case without a Workflow.
 *
 * Cancellation is stored in the row as `refused` with its own reason (0014's
 * CHECK has no `cancelled`, and only an additive migration is allowed), so
 * refused, and expired, read as `cancelled` here: a run that was stopped on
 * purpose, not one that broke.
 */
export function taskState(report: ReportView, instance: InstanceStatus["status"] | null): TaskState {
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
  const open = state.status === "working";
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
