import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { forTenant } from "../db/client";
import { ReportStatusResultSchema, yearsLabel } from "../reports/schema";
import { readReport } from "../reports/store";
import { CANCEL_FAILED, CANCEL_NOT_ALLOWED, TASK_NOT_FOUND, cancelOpenReport, loadOwnedReport, reportStatusOf } from "../reports/tasks";
import { registerTenantTool } from "../tenant/tool";
import { TASK_STATUS_URI } from "../widgets/resources";
import { toolError, withStorage } from "./errors";

const inputSchema = z.strictObject({
  report_id: z
    .uuid({ error: "That isn't a report we recognise. Use the report you just started or checked, or check your most recent report to find it." })
    .describe("The report's ID, from start_sales_report, generate_sales_report or get_report_status."),
  confirmation_token: confirmationTokenField,
});

/**
 * The fallback for tasks/cancel (src/tasks/handlers.ts): Claude and ChatGPT don't
 * support Tasks yet, so without this tool a user could not stop a report that is
 * still running. It shares the rule with tasks/cancel (cancelOpenReport) and
 * answers in get_report_status's shape, so the TaskStatus card shows the result.
 */
export function registerCancelSalesReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "cancel_sales_report",
    {
      title: "Cancel a sales report",
      description:
        "Stops a sales report that is still going: being built, waiting for the user to confirm its size, or built and waiting for an admin's approval. " +
        "Nothing is built or published. Offer this when the user says stop, cancel, abort or call off a report. " +
        "Only the person who started the report, or a company admin, can cancel it. " +
        "A cancelled report can't be restarted: the user starts a new one. " +
        "If the report has already ended (published, cancelled, refused, failed or expired) this says so and changes nothing. " +
        "Give the report_id from start_sales_report, generate_sales_report or get_report_status; if you don't have it, call get_report_status first. " +
        "In apps that support it, the user sees the report's status card.",
      inputSchema,
      outputSchema: ReportStatusResultSchema,
      ui: { resourceUri: TASK_STATUS_URI },
      access: "write",
      untrustedText: true,
      confirm: {
        word: "CANCEL",
        // The same lookup the tool does (the starter or an admin, in the caller's own company), so an ID the caller
        // can't use gets the one "couldn't find that report" answer, and nobody is asked about it.
        describe: async ({ report_id }, tenant) =>
          withStorage("cancel_sales_report", `${CANCEL_FAILED} Check the report's status first if you aren't sure.`, async () => {
            const report = await loadOwnedReport(env, tenant, report_id, "manage");
            if (!report) return toolError(TASK_NOT_FOUND);
            return `Stop report ${report.reportId} for ${yearsLabel(report.year, report.endYear)} for good. Nothing more is built or published, and a cancelled report can't be restarted: you would have to start a new one.`;
          }),
      },
      annotations: {
        // It stops a run for good. Idempotent: cancelling again changes nothing more.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ report_id }, tenant) =>
      withStorage("cancel_sales_report", `${CANCEL_FAILED} Check the report's status first if you aren't sure.`, async () => {
        // The same lookup as tasks/cancel: the starter or a company admin, in the caller's own company.
        // Another company's report, a colleague's (for a regular member) and a made-up ID get one answer,
        // so the tool can't be used to probe for IDs. Only a report found here reaches the Workflow binding.
        const report = await loadOwnedReport(env, tenant, report_id, "manage");
        if (!report) return toolError(TASK_NOT_FOUND);

        const label = `Report ${report.reportId} for ${yearsLabel(report.year, report.endYear)}`;
        const cancelled = await cancelOpenReport(env, tenant, report, { tool: "cancel_sales_report" });
        if (cancelled === "not_allowed") return toolError(CANCEL_NOT_ALLOWED);
        if (!cancelled) {
          // Already over: say how, in the words a status check uses, and change nothing.
          const { status } = await reportStatusOf(env, report);
          return {
            content: [{ type: "text" as const, text: `${label}: ${status.message} It has already ended, so there is nothing to cancel.` }],
            structuredContent: status,
          };
        }

        // Read it again, so the answer is what the row says now, not what it said before.
        const now = (await forTenant(env, tenant, (db) => readReport(db, tenant.orgId, tenant.userId, report.reportId))) ?? report;
        const { status } = await reportStatusOf(env, now);
        return { content: [{ type: "text" as const, text: `${label}: ${status.message}` }], structuredContent: status };
      }),
  );
}
