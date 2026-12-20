import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { forTenant } from "../db/client";
import { describeTables } from "../sales/schema";
import { withStorage } from "./errors";

// Asks for nothing: the schema is the same for every company, and the row
// counts are for the caller's company, from the verified token.
const inputSchema = z.strictObject({});

const outputSchema = z.object({
  tables: z.array(
    z.object({
      name: z.string().describe("The table, as schema.table."),
      design: z.enum(["normalized", "flat"]).describe("normalized: the 3NF design the server uses. flat: the old spreadsheet."),
      description: z.string().describe("What one row of the table means."),
      rows: z.number().int().describe("How many rows the user's company has in this table."),
      columns: z.array(
        z.object({
          name: z.string(),
          type: z.string().describe("The Postgres data type."),
          nullable: z.boolean().describe("True if the column may be empty."),
        }),
      ),
      keys: z.array(
        z.object({
          kind: z.enum(["primary key", "unique", "foreign key"]),
          definition: z.string().describe("The key as Postgres defines it, such as FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)."),
        }),
      ),
    }),
  ),
});

export function registerDescribeSchema(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database: each table, what a row in it means, its columns and types, its primary, unique and foreign keys, and how many rows the user's company has. " +
        "Use it when the user asks how the data is organized, what a table or column holds, how tables relate, or why the design is normalized, and before explaining an answer in terms of tables. " +
        "It returns structure, not sales figures: for those use answer_business_question.",
      inputSchema,
      outputSchema,
      access: "read",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) => {
      return withStorage("describe_schema", "Try again in a moment.", () =>
        forTenant(env, tenant, async (db) => {
          const tables = await describeTables(db, tenant.orgId);

          const text = [
            "The sales database. Every table has org_id, the company that owns the row, and every key includes it, so no row can point at another company's row.",
            ...tables.map(
              (t) =>
                `- ${t.name} (${t.design}, ${t.rows} rows for your company): ${t.description} Columns: ${t.columns.map((c) => c.name).join(", ")}. Keys: ${t.keys.map((k) => k.definition).join("; ")}.`,
            ),
          ].join("\n");

          return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
        }),
      );
    },
  );
}
