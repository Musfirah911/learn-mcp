import type { Db } from "../db/client";

/**
 * describe_schema's queries. They live here, not in the tool, so
 * test/query-check.test.ts can run them as a role that bypasses row-level
 * security and prove the row counts filter by org_id themselves.
 */

/**
 * The tables describe_schema describes, and what each one is for. A fixed
 * list, so the tool never shows the migration bookkeeping or the intermediate
 * 1NF and 2NF tables, and so its answer stays small enough for a model's
 * context. The descriptions say what the columns alone can't: what a row means.
 */
export const TABLES = {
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

export type TableName = keyof typeof TABLES;
export const TABLE_NAMES = Object.keys(TABLES) as TableName[];

export type KeyKind = "primary key" | "unique" | "foreign key";

export type TableDescription = {
  name: TableName;
  design: "normalized" | "flat";
  description: string;
  rows: number;
  columns: { name: string; type: string; nullable: boolean }[];
  keys: { kind: KeyKind; definition: string }[];
};

type ColumnRow = { table: TableName; name: string; type: string; nullable: boolean };
type KeyRow = { table: TableName; kind: KeyKind; definition: string };

/** Every described table, with the company's row count. `orgId` must come from the verified token. */
export async function describeTables(db: Db, orgId: string): Promise<TableDescription[]> {
  // The catalog queries read Postgres's own description of the tables, so this
  // answer can't drift from what the migrations built. They hold no company
  // rows, so they need no org_id.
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

  // Each count names its table in the SQL itself: table names can't be query
  // parameters, and none of them comes from the model.
  const counts = await db.query<Record<TableName, number>>(
    `SELECT (SELECT count(*) FROM public.customers   WHERE org_id = $1)::int AS "public.customers",
            (SELECT count(*) FROM public.categories  WHERE org_id = $1)::int AS "public.categories",
            (SELECT count(*) FROM public.products    WHERE org_id = $1)::int AS "public.products",
            (SELECT count(*) FROM public.orders      WHERE org_id = $1)::int AS "public.orders",
            (SELECT count(*) FROM public.order_items WHERE org_id = $1)::int AS "public.order_items",
            (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS "staging.flat_sales"`,
    [orgId],
  );

  return TABLE_NAMES.map((name) => ({
    name,
    design: TABLES[name].design,
    description: TABLES[name].description,
    rows: counts.rows[0]?.[name] ?? 0,
    columns: columns.rows.filter((c) => c.table === name).map(({ name, type, nullable }) => ({ name, type, nullable })),
    keys: keys.rows.filter((k) => k.table === name).map(({ kind, definition }) => ({ kind, definition })),
  }));
}
