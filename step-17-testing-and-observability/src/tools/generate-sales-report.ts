import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { MAX_REPORT_YEARS, MAX_YEAR, MIN_YEAR, ONLY_AFTER_A_YES, lastFullYear, yearsLabel } from "../reports/schema";
import { measureReport, startReport } from "../reports/start";
import { POLL_WHILE_BUILDING_MS, TASK_TTL_MS, clientSupportsTasks } from "../reports/tasks";
import { registerTenantTool } from "../tenant/tool";
import { TASK_STATUS_URI } from "../widgets/resources";
import { toolError } from "./errors";

const year = (what: string) =>
  z
    .number()
    .int({ error: "That isn't a whole year. Please give a year such as 2025." })
    .min(MIN_YEAR, { error: `That year is too early. Reports can cover ${MIN_YEAR} or later; please give a year such as 2025.` })
    .max(MAX_YEAR, { error: `That year is too far ahead. Reports can cover ${MAX_YEAR} or earlier; please give a year such as 2025.` })
    .optional()
    .describe(what);

const inputSchema = z.strictObject({
  from_year: year(
    "The first calendar year to report on, such as 2025. Leave it out for the last full calendar year (the year before the current one).",
  ),
  to_year: year(
    `The last calendar year, for a report over several years, such as 2023 to 2025. Leave it out for a single year. At most ${MAX_REPORT_YEARS} years.`,
  ),
  // Step 16: a report over several years, for an app that can't follow tasks, is confirmed by the server
  // (src/confirm/gate.ts) instead of by a flag the model could set itself.
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  report_id: z.string().optional().describe("The report's ID, once it has started. It is also the task's ID when the app follows tasks."),
  year: z.number().int().describe("The first year of the report."),
  end_year: z.number().int().nullable().describe("The last year of a report over several years, otherwise null."),
  status: z.literal("running").describe("The report is being built in the background; nothing is ready yet."),
});

type Args = z.output<typeof inputSchema>;

/**
 * The years a call asks for: the ones given, or the last full calendar year.
 * Chosen once and handed to the Workflow as plain numbers (see lastFullYear).
 * Used by the confirmation question and by the tool itself, so they can't disagree.
 */
function resolveYears(args: Pick<Args, "from_year" | "to_year">):
  | { ok: true; first: number; last: number; several: boolean; endYear: number | undefined }
  | { ok: false; error: CallToolResult } {
  const first = args.from_year ?? lastFullYear(new Date());
  const last = args.to_year ?? first;
  if (last < first) {
    return {
      ok: false,
      error: toolError(
        `The last year (${last}) can't be earlier than the first year (${first}). Nothing was started. Please give the years in order, such as ${last} to ${first}.`,
      ),
    };
  }
  if (last - first + 1 > MAX_REPORT_YEARS) {
    return {
      ok: false,
      error: toolError(
        `A report can cover at most ${MAX_REPORT_YEARS} years, and ${yearsLabel(first, last)} is ${last - first + 1}. Nothing was started. Choose a shorter range, or build more than one report.`,
      ),
    };
  }
  const several = last > first;
  return { ok: true, first, last, several, endYear: several ? last : undefined };
}

/**
 * generate_sales_report: the step 13 Workflow, started as an MCP task.
 *
 * It starts the same run as start_sales_report (src/reports/start.ts), for one
 * year or several. What it returns depends on the client, decided per request:
 *   - a client that declared the Tasks extension gets a task handle at once
 *     (resultType "task"); it follows the run with tasks/get, whose task ID is
 *     the report ID and the Workflow instance ID. A report over several years
 *     then asks for confirmation inside the task (input_required): that question
 *     lives in Neon and the Workflow, bound to the company and the person who
 *     started the report, and can be answered once, so there is no client-held
 *     state to seal;
 *   - any other client gets the step 13 answer: a report_id to check with
 *     get_report_status. A report over several years can't ask mid-run for such
 *     a client, so the server asks before it starts anything, the same way as
 *     for every destructive tool (src/confirm/gate.ts): a form, or a sealed
 *     token to send back.
 */
export function registerGenerateSalesReport(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report",
      description:
        "Builds the user's company's sales report in the background: totals by month, and the top products and customers by revenue. " +
        "For one calendar year (the last full year unless the user names another), or for several years with from_year and to_year. " +
        "It takes a few minutes, then waits for a company admin to approve it with approve_report before it is published. " +
        "It returns at once: the report is NOT ready yet. " +
        "If your app follows tasks, the result is a task to follow; for a report over several years the task first asks the user to confirm its size. " +
        "Otherwise it returns a report_id to check with get_report_status, later rather than in a loop; and for a report over several years the server first asks the user " +
        "to confirm the size (a form, or a result with a confirmation_token to send back in a second call with the same arguments) and starts nothing until they do. " +
        "Each call that starts a report starts a new one, so don't call it again for the same years unless the user asks. " +
        ONLY_AFTER_A_YES +
        "If the company has no orders in those years, nothing is started and the error says so.",
      inputSchema,
      outputSchema,
      ui: { resourceUri: TASK_STATUS_URI },
      access: "write",
      annotations: {
        // It only adds a report record and starts a job: nothing is changed or deleted. Not idempotent: two calls start two reports.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      confirm: {
        word: "BUILD",
        // Only a report over several years, and only for a client that can't be asked mid-run. A report the
        // call can't start at all (years out of order, too many) is not asked about: the tool says why.
        when: (args, ctx) => {
          const years = resolveYears(args);
          return years.ok && years.several && !clientSupportsTasks(ctx);
        },
        describe: async (args, tenant) => {
          const years = resolveYears(args);
          if (!years.ok) return years.error;
          const size = await measureReport(env, tenant, "generate_sales_report", {
            year: years.first,
            endYear: years.endYear,
            yearWasChosenForUser: args.from_year === undefined,
          });
          if (!size.ok) return size.error;
          return `Build a sales report for ${yearsLabel(years.first, years.endYear)}. It covers ${size.orders} orders and takes a few minutes, and a company admin has to approve it before it is published. Each confirmed call starts another report.`;
        },
      },
    },
    async ({ from_year, to_year }, tenant, ctx) => {
      const years = resolveYears({ from_year, to_year });
      if (!years.ok) return years.error;
      const { first, several, endYear } = years;
      const request = { year: first, endYear, yearWasChosenForUser: from_year === undefined };
      const tasks = clientSupportsTasks(ctx);
      const header = { year: first, end_year: endYear ?? null };
      const label = yearsLabel(first, endYear);

      // A report over several years for a client that can't follow tasks only gets here after the server
      // asked the user and they agreed, so the run doesn't ask again. A task client's run asks inside the task.
      const confirmedHere = several && !tasks;
      const started = await startReport(env, tenant, "generate_sales_report", { ...request, confirmed: confirmedHere });
      if (!started.ok) return started.error;
      const { reportId } = started;

      const askedInTask = several && tasks;
      const result = {
        content: [
          {
            type: "text" as const,
            text: `Report ${reportId} for ${label} started. It is being built in the background and is not ready yet; check progress with get_report_status. When it is built it waits for a company admin to approve it.`,
          },
        ],
        structuredContent: { ...header, report_id: reportId, status: "running" as const },
      };

      if (!tasks) return result;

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
        statusMessage: askedInTask
          ? `The report has started. Before it is built, you will be asked to confirm that it should cover ${label}.`
          : "The report has started and is being built.",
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
