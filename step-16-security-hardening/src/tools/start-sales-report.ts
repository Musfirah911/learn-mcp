import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_YEAR, MIN_YEAR, ONLY_AFTER_A_YES, lastFullYear } from "../reports/schema";
import { startReport } from "../reports/start";
import { registerTenantTool } from "../tenant/tool";

const inputSchema = z.strictObject({
  year: z
    .number()
    .int({ error: "That isn't a whole year. Please give a year such as 2025." })
    .min(MIN_YEAR, { error: `That year is too early. Reports can cover ${MIN_YEAR} or later; please give a year such as 2025.` })
    .max(MAX_YEAR, { error: `That year is too far ahead. Reports can cover ${MAX_YEAR} or earlier; please give a year such as 2025.` })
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
        ONLY_AFTER_A_YES +
        "If the company has no orders in that year, nothing is started and the error says so.",
      inputSchema,
      outputSchema,
      access: "write",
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

      // Checks there is something to report, records the run, then starts the
      // Workflow, whose instance ID is the report's ID (src/reports/start.ts).
      const started = await startReport(env, tenant, "start_sales_report", { year, yearWasChosenForUser: requested === undefined });
      if (!started.ok) return started.error;
      const { reportId } = started;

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
