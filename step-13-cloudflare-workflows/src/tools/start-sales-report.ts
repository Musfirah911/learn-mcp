import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import { MAX_YEAR, MIN_YEAR, lastFullYear } from "../reports/schema";
import { insertReport, stopReport, yearHasOrders } from "../reports/store";
import { tenantEnvelope } from "../tenant/keys";
import { registerTenantTool } from "../tenant/tool";
import { storageError, toolError } from "./errors";

const inputSchema = z.strictObject({
  year: z
    .number()
    .int({ error: "year must be a whole number, such as 2025." })
    .min(MIN_YEAR, { error: `year must be ${MIN_YEAR} or later, such as 2025.` })
    .max(MAX_YEAR, { error: `year must be ${MAX_YEAR} or earlier, such as 2025.` })
    .optional()
    .describe("The calendar year to report on, such as 2025. Leave it out for the last full calendar year (the year before the current one)."),
});

const outputSchema = z.object({
  report_id: z.string().describe("The report's ID. Pass it to get_report_status to follow progress, and to approve_report to approve it."),
  year: z.number().int(),
  status: z.literal("running").describe("The report is being built in the background. Nothing is ready yet."),
});

export function registerStartSalesReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Starts a background job that builds the user's company's sales report for one calendar year (the last full year unless the user names another): totals by month, " +
        "and the top products and customers by revenue. It takes a few minutes, then WAITS for a company admin to approve it with approve_report " +
        "before it is published. It returns a report_id at once: the report is NOT ready yet. " +
        "Tell the user it has started, then call get_report_status with the report_id to see which step it is at, " +
        "and the finished figures once they exist. Check again later rather than calling in a loop. " +
        "Each call starts a new report, so don't call it again for the same year unless the user asks. " +
        "If the company has no orders in that year, nothing is started and the error says so.",
      inputSchema,
      outputSchema,
      annotations: {
        // It writes, but only adds a report record and starts a job: nothing is changed or deleted.
        // Not idempotent: the same call twice starts two reports.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year: requested }, tenant) => {
      // The default is chosen here, once, and handed to the Workflow as a plain number: the Workflow's
      // step names are built from the year, so it must not change during a run (see lastFullYear).
      const year = requested ?? lastFullYear(new Date());
      const reportId = crypto.randomUUID();

      // 1. Check there is something to report, then record the run and commit.
      // The Workflow's steps look the row up, so it must exist before they start.
      try {
        if (!(await forTenant(env, tenant, (db) => yearHasOrders(db, tenant.orgId, year)))) {
          return toolError(
            `Your company has no orders in ${year}${requested === undefined ? " (the last full year, used because no year was given)" : ""}, so there is nothing to report. Try another year by passing year; get_sales_summary grouped by month shows which months have sales.`,
          );
        }
        await forTenant(env, tenant, (db) => insertReport(db, tenant.orgId, { reportId, createdBy: tenant.userId, year }));
      } catch (error) {
        return storageError("start_sales_report", error, "Nothing was started; try again in a moment.");
      }

      // 2. Start the Workflow. Its instance ID is the report's ID. The company
      // and user come from the verified context, through the tenant envelope,
      // never from the tool's input.
      try {
        await env.SALES_REPORT.create({ id: reportId, params: { tenant: tenantEnvelope(tenant), year } });
      } catch (error) {
        // Mark the run failed so get_report_status doesn't show it running for ever.
        console.error(JSON.stringify({ tool: "start_sales_report", event: "workflow_create_failed", code: errorCode(error) }));
        await forTenant(env, tenant, (db) =>
          stopReport(db, tenant.orgId, reportId, "failed", "The report could not be started. Start it again.", null),
        ).catch(() => {});
        return toolError("The report couldn't be started, so nothing is running. Try again in a moment.");
      }

      const result = { report_id: reportId, year, status: "running" as const };
      return {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${year} started. It is being built in the background and is not ready yet; check progress with get_report_status. When it is built it waits for a company admin to approve it.`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
