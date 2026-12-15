import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { REPORT_STATUSES, ReportSummarySchema, summaryLines, yearsLabel } from "../reports/schema";
import { readReport } from "../reports/store";
import { type TaskState, instanceStatus, isOpen, taskState } from "../reports/tasks";
import { registerTenantTool } from "../tenant/tool";
import { toolError, withStorage } from "./errors";

const inputSchema = z.strictObject({
  report_id: z
    .uuid({ error: "That isn't a report we recognise. Use the report you just started, or leave it out to see your most recent report." })
    .optional()
    .describe("The report's ID, as returned by start_sales_report. Leave it out for the user's most recent report."),
});

const outputSchema = z.object({
  report_id: z.string(),
  year: z.number().int().describe("The first year of the report."),
  end_year: z.number().int().nullable().describe("The last year of a report over several years, otherwise null."),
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
});

type Status = z.infer<typeof outputSchema>;

/**
 * The status as a few plain sentences. `task` is the same state a task shows
 * (src/reports/tasks.ts), so a client without Tasks reads the same progress,
 * and the same reasons for a cancelled or failed report, as one with them.
 */
function describeStatus(s: Status, task: TaskState): string {
  const id = `Report ${s.report_id} for ${yearsLabel(s.year, s.end_year)}`;
  switch (s.state) {
    case "running":
      if (task.status === "input_required") {
        return `${id} has not started building. It is waiting for the person who started it to confirm that it should be built, in the app that started it. Check again after they have answered.`;
      }
      return `${id} is still being built. ${task.statusMessage} Check again in a little while.`;
    case "awaiting_approval":
      return [
        `${id} is built and is waiting for a company admin to approve it with approve_report. It is NOT published yet.`,
        ...(s.summary ? summaryLines(s.summary) : []),
      ].join("\n");
    case "published":
      return [`${id} was published${s.published_at ? ` at ${s.published_at}` : ""}.`, ...(s.summary ? summaryLines(s.summary) : [])].join("\n");
    default:
      // refused, failed or expired. The reason is already a full sentence in plain words; the state code and step name stay in the structured fields.
      return `The ${yearsLabel(s.year, s.end_year)} report was stopped. ${s.reason ?? "No reason was recorded, but nothing was published."}`;
  }
}

export function registerGetReportStatus(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Reports where a sales report started with start_sales_report is: still being built (and at which step), built and waiting for an admin's approval, " +
        "published, or stopped (cancelled, refused, failed or expired) with the reason. Once the figures exist it includes them: the totals, each month, " +
        "and the top products and customers. Figures shown while the state is awaiting_approval are not published yet. " +
        "Give the report_id, or leave it out for the user's most recent report. It shows reports in the user's own company only. " +
        "If finished is false, the report is still in progress in the background: tell the user, and check again later rather than calling in a loop. " +
        "A stopped report can't be restarted: the user starts a new one.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ report_id }, tenant) =>
      withStorage("get_report_status", "Nothing was changed. Please try again in a moment.", async () => {
        // The company and user come from the verified context. Another
        // company's report and one that doesn't exist get the same answer, so
        // the tool can't be used to probe for IDs. The Workflow is asked about
        // only AFTER the report is found here: instance IDs are global to the
        // Worker, so an ID must never reach env.SALES_REPORT unchecked.
        const report = await forTenant(env, tenant, (db) => readReport(db, tenant.orgId, tenant.userId, report_id ?? null));
        if (!report) {
          return toolError(
            report_id
              ? "We couldn't find that report in your company. Check that you have the right one, or ask for your most recent report instead."
              : "You haven't started a report yet. Ask for a year-end sales report to be started, then check on it here.",
          );
        }

        // The same reading a task gets (src/reports/tasks.ts), so the progress and every reason match.
        // A run that Neon shows as going, but Workflows says has crashed or was terminated, is
        // reported as what it is: failed, or cancelled (stored as refused), with the same plain reason.
        const open = isOpen(report);
        const task = taskState(report, open ? await instanceStatus(env, report.reportId) : null);
        const ended = open && (task.status === "failed" || task.status === "cancelled");
        const state: Status["state"] = ended ? (task.status === "failed" ? "failed" : "refused") : report.status;
        const status: Status = {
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
        };
        return { content: [{ type: "text" as const, text: describeStatus(status, task) }], structuredContent: status };
      }),
  );
}
