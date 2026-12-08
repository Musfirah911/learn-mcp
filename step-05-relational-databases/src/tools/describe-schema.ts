import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { withDb } from "../db/client";
import { withStorage } from "./errors";

/**
 * The tables this tool describes, and what each one is for. A fixed list, so
 * the tool never shows the migration bookkeeping or the intermediate 1NF and
 * 2NF tables, and so its answer stays small enough for a model's context.
 * The descriptions say what the columns alone can't: what a row means.
 */
const TABLES = {
  "public.customers": {
    design: "normalized",
    description: "One row per customer of the company: name, email (unique per company, stored in lower case) and current city.",
  },
  "public.categories": {
    design: "normalized",
    description: "One row per product category. A category exists on its own, even with no products or sales.",
  },
  "public.products": {
    design: "normalized",
    description: "The catalog: one row per product, with its category and list_price, the price it sells for today.",
  },
  "public.orders": {
    design: "normalized",
    description: "One row per order: the order number people quote, the customer who placed it, and the date.",
  },
  "public.order_items": {
    design: "normalized",
    description:
      "One row per product in an order: quantity and unit_price, the price this order paid. unit_price is a copy on purpose, so a later list-price change never rewrites past sales. A line's total is quantity * unit_price, computed when read.",
  },
  "staging.flat_sales": {
    design: "flat",
    description:
      "The original spreadsheet, kept for comparison: one row per order line with the customer's and product's details typed out on every row. It breaks 1NF, 2NF and 3NF on purpose; the server's answers come from the normalized tables.",
  },
} as const;

type TableName = keyof typeof TABLES;
const TABLE_NAMES = Object.keys(TABLES) as TableName[];

// Asks for nothing: the schema is the same for every company, and the row
// counts are for the caller's company, from the verified token.
const inputSchema = z.object({});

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

type ColumnRow = { table: TableName; name: string; type: string; nullable: boolean };
type KeyRow = { table: TableName; kind: "primary key" | "unique" | "foreign key"; definition: string };

export function registerDescribeSchema(server: McpServer, env: Env): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the sales database: each table, what a row in it means, its columns and types, its primary, unique and foreign keys, and how many rows the user's company has. " +
        "Use it when the user asks how the data is organized, what a table or column holds, how tables relate, or why the design is normalized, and before explaining an answer in terms of tables. " +
        "It returns structure, not sales figures: for those use answer_business_question.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const { orgId } = requireIdentity(ctx);

      return withStorage("describe_schema", "Try again in a moment.", () =>
        withDb(env, async (db) => {
          // The catalog queries read Postgres's own description of the tables,
          // so this answer can't drift from what the migrations built.
          const columns = await db.query<ColumnRow>(
            `SELECT table_schema || '.' || table_name AS "table",
                    column_name AS name,
                    data_type AS type,
                    is_nullable = 'YES' AS nullable
             FROM information_schema.columns
             WHERE table_schema || '.' || table_name = ANY($1::text[])
             ORDER BY table_schema, table_name, ordinal_position`,
            [TABLE_NAMES],
          );

          const keys = await db.query<KeyRow>(
            `SELECT n.nspname || '.' || t.relname AS "table",
                    CASE con.contype WHEN 'p' THEN 'primary key' WHEN 'u' THEN 'unique' ELSE 'foreign key' END AS kind,
                    pg_get_constraintdef(con.oid) AS definition
             FROM pg_constraint con
             JOIN pg_class t     ON t.oid = con.conrelid
             JOIN pg_namespace n ON n.oid = t.relnamespace
             WHERE con.contype IN ('p', 'u', 'f')
               AND n.nspname || '.' || t.relname = ANY($1::text[])
             ORDER BY n.nspname, t.relname, position(con.contype::text IN 'puf'), con.conname`,
            [TABLE_NAMES],
          );

          // Each count names its table in the SQL itself: table names can't be
          // query parameters, and none of them comes from the model.
          const counts = await db.query<Record<TableName, number>>(
            `SELECT (SELECT count(*) FROM public.customers   WHERE org_id = $1)::int AS "public.customers",
                    (SELECT count(*) FROM public.categories  WHERE org_id = $1)::int AS "public.categories",
                    (SELECT count(*) FROM public.products    WHERE org_id = $1)::int AS "public.products",
                    (SELECT count(*) FROM public.orders      WHERE org_id = $1)::int AS "public.orders",
                    (SELECT count(*) FROM public.order_items WHERE org_id = $1)::int AS "public.order_items",
                    (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS "staging.flat_sales"`,
            [orgId],
          );

          const tables = TABLE_NAMES.map((name) => ({
            name,
            design: TABLES[name].design,
            description: TABLES[name].description,
            rows: counts.rows[0]?.[name] ?? 0,
            columns: columns.rows.filter((c) => c.table === name).map(({ name, type, nullable }) => ({ name, type, nullable })),
            keys: keys.rows.filter((k) => k.table === name).map(({ kind, definition }) => ({ kind, definition })),
          }));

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
