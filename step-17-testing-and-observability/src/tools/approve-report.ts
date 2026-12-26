import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import { APPROVAL_EVENT, type ApprovalPayload, STATUS_IN_WORDS } from "../reports/schema";
import { findReport } from "../reports/store";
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

export function registerApproveReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Admins only. Approves a sales report that get_report_status shows as awaiting_approval, so the report's job can publish it. " +
        "Read the report's figures with get_report_status first and confirm with the user before approving. " +
        "It only SENDS the approval: the report is published a moment later, when the job's last step checks again that the person who started the report " +
        "is still a member and the approver is still an admin. Tell the user the approval was sent, then call get_report_status to see it published. " +
        "A report that is still being built, or that was refused, failed, expired or already published, can't be approved.",
      inputSchema,
      outputSchema,
      access: "admin",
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

      return withStorage("approve_report", "Nothing was approved. Please try again in a moment.", async () => {
        // Found in the caller's own company first (another company's report and
        // one that doesn't exist look the same). Only then does the ID reach the
        // Workflow binding: instance IDs are global to the Worker.
        const found = await forTenant(env, tenant, (db) => findReport(db, tenant.orgId, report_id));
        if (!found) {
          return toolError(
            "We couldn't find that report in your company, so nothing was approved. Check the report's progress to make sure you have the right one.",
          );
        }
        if (found.status === "running") {
          return toolError(
            "That report is still being built, so it can't be approved yet. Check its progress again in a little while, and approve it once it is waiting for approval.",
          );
        }
        if (found.status === "published") {
          return toolError("That report was already published. There is nothing more to approve.");
        }
        if (found.status !== "awaiting_approval") {
          return toolError(`That report ${STATUS_IN_WORDS[found.status]}, so it can't be approved. Start a new report if you still need one.`);
        }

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
