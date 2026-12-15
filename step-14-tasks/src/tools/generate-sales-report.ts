import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_YEAR, MIN_YEAR, lastFullYear } from "../reports/schema";
import { startReport } from "../reports/start";
import { POLL_WHILE_BUILDING_MS, TASK_TTL_MS, clientSupportsTasks } from "../reports/tasks";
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
  report_id: z.string().describe("The report's ID. It is also the task's ID when the app follows tasks."),
  year: z.number().int(),
  status: z.literal("running").describe("The report is being built in the background. Nothing is ready yet."),
});

/**
 * generate_sales_report: the step 13 Workflow, started as an MCP task.
 *
 * It starts exactly the same run as start_sales_report (src/reports/start.ts).
 * What it returns depends on the client, decided per request:
 *   - a client that declared the Tasks extension gets a task handle at once
 *     (resultType "task"); it follows the run with tasks/get, whose task ID is
 *     the report ID and the Workflow instance ID;
 *   - any other client gets the step 13 answer: a report_id to check with
 *     get_report_status. start_sales_report and get_report_status stay for them.
 */
export function registerGenerateSalesReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a year-end sales report",
      description:
        "Builds the user's company's sales report for one calendar year (the last full year unless the user names another) in the background: " +
        "totals by month, and the top products and customers by revenue. It takes a few minutes, then waits for a company admin to approve it " +
        "with approve_report before it is published. It returns at once: the report is NOT ready yet. " +
        "If your app follows tasks, the result is a task to follow; otherwise it returns a report_id to check with get_report_status, later rather than in a loop. " +
        "Each call starts a new report, so don't call it again for the same year unless the user asks. " +
        "If the company has no orders in that year, nothing is started and the error says so.",
      inputSchema,
      outputSchema,
      annotations: {
        // It only adds a report record and starts a job: nothing is changed or deleted. Not idempotent: two calls start two reports.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year: requested }, tenant, ctx) => {
      // Chosen once and handed to the Workflow as a plain number (see lastFullYear).
      const year = requested ?? lastFullYear(new Date());
      const started = await startReport(env, tenant, "generate_sales_report", year, requested === undefined);
      if (!started.ok) return started.error;
      const { reportId } = started;

      const result = {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${year} started. It is being built in the background and is not ready yet; check progress with get_report_status. When it is built it waits for a company admin to approve it.`,
          },
        ],
        structuredContent: { report_id: reportId, year, status: "running" as const },
      };

      if (!clientSupportsTasks(ctx)) return result;

      // The task handle. The row and the instance both exist by now, so tasks/get
      // already works for this ID, as the spec requires before a handle is handed out.
      // content and structuredContent stay alongside it: the SDK checks every result of a tool
      // with an output schema for them, and a client reading it as a plain result still gets the ID.
      const now = new Date().toISOString();
      const task = {
        ...result,
        resultType: "task",
        taskId: reportId,
        status: "working",
        statusMessage: "The report has started and is being built.",
        createdAt: now,
        lastUpdatedAt: now,
        ttlMs: TASK_TTL_MS,
        pollIntervalMs: POLL_WHILE_BUILDING_MS,
      };
      // The SDK's CallToolResult type has no task fields (its task types are the older vocabulary),
      // but tools/call passes a handler's resultType through to the wire unchanged.
      return task as CallToolResult;
    },
  );
}
