import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import { APPROVAL_EVENT, type ApprovalPayload, STATUS_IN_WORDS, yearsLabel } from "../reports/schema";
import { type ReportView, readReport } from "../reports/store";
import type { TenantContext } from "../tenant/context";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, toolError, withStorage } from "./errors";
import { tagFailure, withSpan, safeConsole } from "../observability";

const inputSchema = z.strictObject({
  report_id: z
    .uuid({ error: "That isn't a report we recognise. Use the report you just started or checked, or check your most recent report to find it." })
    .describe("The report's ID, from start_sales_report or get_report_status."),
});

const outputSchema = z.object({
  report_id: z.string(),
  status: z.literal("approval_sent").describe("The approval was delivered to the report's job. The report is not published yet."),
});

const FAILED = "Nothing was approved. Please try again in a moment.";

/**
 * The report if it can be approved now, otherwise what to tell the person. Used before anyone is asked and again
 * when the tool runs, so nobody is asked about a report that can't be approved. Found in the caller's own company:
 * another company's report and one that doesn't exist look the same.
 */
async function waitingReport(env: Env, tenant: TenantContext, reportId: string): Promise<{ report: ReportView } | { refusal: ReturnType<typeof toolError> }> {
  const report = await forTenant(env, tenant, (db) => readReport(db, tenant.orgId, tenant.userId, reportId));
  const no = (text: string) => ({ refusal: toolError(text) });
  if (!report) {
    return no("We couldn't find that report in your company, so nothing was approved. Check the report's progress to make sure you have the right one.");
  }
  if (report.status === "running") {
    return no("That report is still being built, so it can't be approved yet. Check its progress again in a little while, and approve it once it is waiting for approval.");
  }
  if (report.status === "published") return no("That report was already published. There is nothing more to approve.");
  if (report.status !== "awaiting_approval") {
    return no(`That report ${STATUS_IN_WORDS[report.status]}, so it can't be approved. Start a new report if you still need one.`);
  }
  return { report };
}

export function registerApproveReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Admins only. Approves a sales report that get_report_status shows as awaiting_approval, so the report's job can publish it. " +
        "Read the report's figures with get_report_status first and show them to the user. The server then asks the user to confirm (in a form, or on Stockroom's own page). " +
        "It only SENDS the approval: the report is published a moment later, when the job's last step checks again that the person who started the report " +
        "is still a member and the approver is still an admin. Tell the user the approval was sent, then call get_report_status to see it published. " +
        "A report that is still being built, or that was refused, failed, expired or already published, can't be approved.",
      inputSchema,
      outputSchema,
      access: "admin",
      // Publishing is the person's decision, not the model's. Members are refused before being asked.
      confirm: {
        word: "PUBLISH",
        describe: async ({ report_id }, tenant) =>
          withStorage("approve_report", FAILED, async () => {
            const found = await waitingReport(env, tenant, report_id);
            if ("refusal" in found) return found.refusal;
            const { report } = found;
            const totals = report.summary?.totals;
            const figures = totals ? ` It shows ${totals.orders} orders, ${totals.units} units and ${totals.revenue.toFixed(2)} USD in sales.` : "";
            return `Approve and publish your company's sales report for ${yearsLabel(report.year, report.endYear)}.${figures} Everyone in your company can then read it as published, and it can't be unpublished here.`;
          }),
      },
      annotations: {
        // It sends an event; it doesn't change or delete any data itself.
        // Idempotent: a second approval of the same report publishes it once.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ report_id }, tenant) => {
      // Checked on the server, on every call, with the role the guard read from
      // D1 for this request. The job checks the approver's role again when it publishes.
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      return withStorage("approve_report", FAILED, async () => {
        // Only a report found in the caller's own company reaches the Workflow binding: instance IDs are global to the Worker.
        const found = await waitingReport(env, tenant, report_id);
        if ("refusal" in found) return found.refusal;

        // The approver is the verified caller, never a value from the tool's input.
        const payload: ApprovalPayload = { approverId: tenant.userId };
        try {
          const instance = await env.SALES_REPORT.get(report_id);
          await withSpan("workflow.send_event", { "request.id": tenant.requestId }, async () => instance.sendEvent({ type: APPROVAL_EVENT, payload }));
        } catch (error) {
          safeConsole.error(JSON.stringify({ tool: "approve_report", event: "send_event_failed", code: errorCode(error) }));
          return tagFailure(toolError("The approval couldn't be passed on to the report because of a problem on our side, so nothing was approved. Please try again in a moment."), "error", "workflow");
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Approval sent for report ${report_id}. It is published when the job's last step has re-checked the approval; check with get_report_status.`,
            },
          ],
          structuredContent: { report_id, status: "approval_sent" as const },
        };
      });
    },
  );
}
