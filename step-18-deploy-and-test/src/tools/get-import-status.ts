import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { quoteValue } from "./untrusted";
import { forTenant } from "../db/client";
import { readImportProgress } from "../imports/store";
import { registerTenantTool } from "../tenant/tool";
import { toolError, withStorage } from "./errors";

/** How many failed rows one answer lists. The rest are counted, to keep the answer small. */
export const MAX_FAILURES_SHOWN = 10;

const inputSchema = z.strictObject({
  import_id: z
    .uuid({ error: "That isn't an import ID we recognise. Use the one bulk_import_orders gave you." })
    .optional()
    .describe("The import's ID, as returned by bulk_import_orders. Leave it out for the user's most recent import."),
});

const outputSchema = z.object({
  import_id: z.string().nullable().describe("Null only when state is none."),
  started_at: z.string().nullable().describe("When the import was started, in UTC. Null only when state is none."),
  state: z
    .enum(["none", "running", "finished", "refused", "failed"])
    .describe(
      "none: the user hasn't started any import. running: rows are still waiting in the background. finished: every row was imported or failed. " +
        "refused: stopped because the user who started it lost the right to import. failed: it could not be queued, so nothing ran.",
    ),
  finished: z.boolean().describe("True when nothing more will happen to this import. If false, check again in a little while."),
  reason: z.string().nullable().describe("Why the import was refused or failed, otherwise null."),
  total_rows: z.number().int(),
  rows_done: z.number().int().describe("Rows imported as order lines."),
  rows_failed: z.number().int().describe("Rows not imported; see failures."),
  rows_waiting: z.number().int().describe("Rows not processed yet. For a refused or failed import they never will be."),
  failures: z
    .array(
      z.object({
        row: z.number().int().describe("The row's number in the CSV: 1 is the first line after the header."),
        order_no: z.string().nullable(),
        reason: z.string(),
      }),
    )
    .describe(`The first failed rows in file order, at most ${MAX_FAILURES_SHOWN}.`),
  failures_not_shown: z.number().int().describe("How many more rows failed than are listed in failures."),
});

type Status = z.infer<typeof outputSchema>;

/** Having no import yet is an ordinary answer, not an error. */
const NO_IMPORT: Status = {
  import_id: null,
  started_at: null,
  state: "none",
  finished: true,
  reason: null,
  total_rows: 0,
  rows_done: 0,
  rows_failed: 0,
  rows_waiting: 0,
  failures: [],
  failures_not_shown: 0,
};
const NO_IMPORT_TEXT = "You haven't imported any orders yet, so there is nothing to check. When you have a CSV file of orders, I can import it for you.";

function describeStatus(s: Status): string {
  const head =
    s.state === "running"
      ? `Import ${s.import_id} is still running: ${s.rows_done} of ${s.total_rows} rows imported, ${s.rows_failed} failed, ${s.rows_waiting} waiting. Check again in a little while.`
      : s.state === "finished"
        ? `Import ${s.import_id} is finished: ${s.rows_done} of ${s.total_rows} rows imported, ${s.rows_failed} failed.`
        : `Import ${s.import_id} was ${s.state}: ${s.reason ?? "no reason was recorded."} ${s.rows_done} of ${s.total_rows} rows were imported, ${s.rows_failed} failed, ${s.rows_waiting} were not processed.`;
  const lines = s.failures.map((f) => `- Row ${f.row}${f.order_no ? ` (${quoteValue(f.order_no, 60)})` : ""}: ${f.reason}`);
  if (s.failures_not_shown > 0) lines.push(`- ...and ${s.failures_not_shown} more failed rows not listed here.`);
  return [head, ...(lines.length > 0 ? ["Failed rows:", ...lines] : [])].join("\n");
}

export function registerGetImportStatus(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "get_import_status",
    {
      title: "Check an order import",
      description:
        "Reports the progress of a bulk order import the user started with bulk_import_orders: rows imported, rows failed with the reason for each, " +
        "rows still waiting, and whether the import is finished. Give the import_id, or leave it out for the user's most recent import. " +
        `Lists at most ${MAX_FAILURES_SHOWN} failed rows and counts the rest. It shows only imports this user started. ` +
        "If finished is false, the import is still running in the background: tell the user, and check again later rather than calling in a loop. " +
        "To fix failed rows, the user corrects them and imports just those rows in a new file.",
      inputSchema,
      outputSchema,
      access: "read",
      untrustedText: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ import_id }, tenant) =>
      withStorage("get_import_status", "Nothing was changed; try again in a moment.", async () => {
        // The company and the user come from the verified context. Another
        // user's import, another company's, and one that doesn't exist all
        // get the same answer, so the tool can't be used to probe for IDs.
        const progress = await forTenant(env, tenant, (db) =>
          readImportProgress(db, tenant.orgId, tenant.userId, import_id ?? null, MAX_FAILURES_SHOWN),
        );
        if (!progress) {
          // An ID that matches nothing is still an error: the caller asked for a particular import.
          if (import_id) {
            return toolError("We couldn't find that import among the ones you started. Check the ID, or ask without one to see your most recent import.");
          }
          return { content: [{ type: "text" as const, text: NO_IMPORT_TEXT }], structuredContent: NO_IMPORT };
        }

        const processed = progress.rowsDone + progress.rowsFailed;
        const state: Status["state"] =
          progress.status !== "queued" ? progress.status : processed >= progress.totalRows ? "finished" : "running";
        const status: Status = {
          import_id: progress.importId,
          started_at: progress.createdAt,
          state,
          finished: state !== "running",
          reason: progress.statusReason,
          total_rows: progress.totalRows,
          rows_done: progress.rowsDone,
          rows_failed: progress.rowsFailed,
          rows_waiting: Math.max(0, progress.totalRows - processed),
          failures: progress.failures.map((f) => ({ row: f.rowNo, order_no: f.orderNo, reason: f.reason })),
          failures_not_shown: Math.max(0, progress.rowsFailed - progress.failures.length),
        };
        return { content: [{ type: "text" as const, text: describeStatus(status) }], structuredContent: status };
      }),
  );
}
