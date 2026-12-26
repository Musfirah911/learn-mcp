import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { forTenant } from "../db/client";
import { buildImportMessages, parseImportCsv } from "../imports/csv";
import { CSV_COLUMNS, MAX_CSV_BYTES, MAX_ROWS } from "../imports/schema";
import { insertImport, stopImport } from "../imports/store";
import { tenantEnvelope } from "../tenant/keys";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, storageError, toolError } from "./errors";
import { tagFailure, currentTrace, withSpan, safeConsole } from "../observability";

const HEADER = CSV_COLUMNS.join(",");

const inputSchema = z.strictObject({
  csv: z
    .string()
    .min(1, { error: "The file is empty. Send its text, starting with the line of column names." })
    // Zod counts characters; the byte limit is checked again in the handler.
    .max(MAX_CSV_BYTES, { error: "The file is too large (the limit is about 64 KB). Split it and import each part separately." })
    .describe(
      `The CSV text. The first line must be exactly: ${HEADER}. Then one line per order line, up to ${MAX_ROWS}: ` +
        "order_no is the customer's own order number (lines with the same order_no form one order), order_date is YYYY-MM-DD, " +
        "customer_email and product must match an existing customer and catalog product, quantity is a whole number, " +
        "unit_price is the price charged at the time. Wrap a value that contains a comma in double quotes.",
    ),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  import_id: z.string().describe("The import's ID. Pass it to get_import_status to see progress."),
  total_rows: z.number().int().describe("How many CSV rows were queued."),
  status: z.literal("queued").describe("The rows are waiting to be imported in the background. Nothing is imported yet."),
});

export function registerBulkImportOrders(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "bulk_import_orders",
    {
      title: "Import orders from CSV",
      description:
        "Admins only. Starts a background import of past orders from CSV text into the user's company, " +
        `up to ${MAX_ROWS} rows and ${MAX_CSV_BYTES} bytes per call. The header must be exactly: ${HEADER}. ` +
        "It only checks the file's shape and queues the rows, then returns an import_id at once: the orders are NOT saved yet. " +
        "Tell the user the import has started, then call get_import_status with the import_id to see rows done and rows that failed, with reasons. " +
        "Each call starts a new import, so don't call it again for the same file unless the user asks. " +
        "If the file's shape is wrong, nothing is queued and the error says what to fix.",
      inputSchema,
      outputSchema,
      access: "admin",
      confirm: {
        word: "IMPORT",
        // The same check the tool does first, so a file with the wrong shape is refused before anyone is asked.
        describe: ({ csv }) => {
          const parsed = parseImportCsv(csv);
          if (!parsed.ok) return toolError(parsed.error);
          const orders = new Set(parsed.rows.map((row) => row.orderNo)).size;
          const rows = parsed.rows.length;
          return `Import ${rows} row${rows === 1 ? "" : "s"} from this file into your company as ${orders} past order${orders === 1 ? "" : "s"}. They are saved in the background and can't be undone in one step, and starting the same file again imports it again.`;
        },
      },
      annotations: {
        // It writes, but only adds orders: it never changes or deletes one.
        // Not idempotent: the same call twice starts two imports. It touches
        // only this company's own database.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ csv }, tenant) => {
      // Checked on the server, on every call, with the role the guard read
      // from D1 for this request. The consumer checks it again for each message.
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      const parsed = parseImportCsv(csv);
      if (!parsed.ok) return toolError(parsed.error);

      const importId = crypto.randomUUID();
      const totalRows = parsed.rows.length;

      // 1. Record the import first and commit. A message must never reach the
      // consumer before the import it belongs to exists.
      try {
        await forTenant(env, tenant, (db) =>
          insertImport(db, tenant.orgId, { importId, createdBy: tenant.userId, totalRows }),
        );
      } catch (error) {
        return storageError("bulk_import_orders", error, "Nothing was imported. Please try again in a moment.");
      }

      // 2. Queue the rows. The company and user come from the verified
      // context, through the tenant envelope, never from the tool's input.
      const messages = buildImportMessages(tenantEnvelope(tenant), importId, parsed.rows);
      try {
        const trace = currentTrace();
        await withSpan("queue.send", { "request.id": tenant.requestId, "queue.messages": messages.length }, () =>
          env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body: { ...body, ...trace } }))),
        );
      } catch (error) {
        // sendBatch stores all of the messages or none. Mark the import
        // failed so get_import_status doesn't show it waiting forever.
        safeConsole.error(JSON.stringify({ tool: "bulk_import_orders", event: "queue_send_failed", name: error instanceof Error ? error.name : "unknown" }));
        await forTenant(env, tenant, (db) =>
          stopImport(db, tenant.orgId, importId, "failed", "The import could not be started. Please start it again."),
        ).catch(() => {});
        return tagFailure(toolError("The import couldn't be started, so nothing will be imported. Try again in a moment."), "error", "queue");
      }

      const result = { import_id: importId, total_rows: totalRows, status: "queued" as const };
      return {
        content: [
          {
            type: "text" as const,
            text: `Import ${importId} started: ${totalRows} rows queued in ${messages.length} message${messages.length === 1 ? "" : "s"}. Nothing is saved yet; check progress with get_import_status.`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
