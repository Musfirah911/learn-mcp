import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import { APPROVAL_EVENT, type ApprovalPayload } from "../reports/schema";
import { findReport } from "../reports/store";
import { registerTenantTool } from "../tenant/tool";
import { toolError, withStorage } from "./errors";

const inputSchema = z.strictObject({
  report_id: z
    .uuid({ error: "report_id must be the ID start_sales_report returned, such as 2f1d6f0a-52a5-4d0c-8a51-6f0c3f8f5b10." })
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
        return toolError(
          "Forbidden (403): only a company admin can approve a report, and you are a member. Nothing was approved. Ask an admin in your company to approve it.",
        );
      }

      return withStorage("approve_report", "Nothing was approved; try again in a moment.", async () => {
        // Found in the caller's own company first (another company's report and
        // one that doesn't exist look the same). Only then does the ID reach the
        // Workflow binding: instance IDs are global to the Worker.
        const found = await forTenant(env, tenant, (db) => findReport(db, tenant.orgId, report_id));
        if (!found) {
          return toolError(`No report ${report_id} was found in your company. Check the ID with get_report_status.`);
        }
        if (found.status === "running") {
          return toolError(
            `Report ${report_id} is still being built, so it can't be approved yet. Check get_report_status until the state is awaiting_approval, then approve it.`,
          );
        }
        if (found.status === "published") {
          return toolError(`Report ${report_id} was already published. There is nothing more to approve.`);
        }
        if (found.status !== "awaiting_approval") {
          return toolError(
            `Report ${report_id} was ${found.status}, so it can't be approved. Start a new report with start_sales_report.`,
          );
        }

        // The approver is the verified caller, never a value from the tool's input.
        const payload: ApprovalPayload = { approverId: tenant.userId };
        try {
          const instance = await env.SALES_REPORT.get(report_id);
          await instance.sendEvent({ type: APPROVAL_EVENT, payload });
        } catch (error) {
          console.error(JSON.stringify({ tool: "approve_report", event: "send_event_failed", code: errorCode(error) }));
          return toolError("The approval couldn't be delivered to the report's job, so nothing was approved. Try again in a moment.");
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
