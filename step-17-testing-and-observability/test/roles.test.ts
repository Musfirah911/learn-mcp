import { describe, expect, it } from "vitest";
import { asConnector, withOwnerDb } from "./db";

// What the database itself promises, read from Postgres's catalog. These read
// as the owner only because the catalog is the same for everyone; anything
// that shows what the connector can or can't *do* runs as the connector.

const CONNECTOR = "stockroom_connector";

/** Every table that holds a company's rows. */
const TENANT_TABLES = [
  "public.categories",
  "public.company_playbook", // migration 0012
  "public.company_settings", // migration 0009
  "public.customers",
  "public.events", // migration 0016
  "public.import_rows", // migration 0013
  "public.imports", // migration 0013
  "public.order_items",
  "public.orders",
  "public.policy_documents", // migration 0010
  "public.policy_passages", // migration 0010
  "public.products",
  "public.sales_report_lines", // migration 0014
  "public.sales_report_year_lines", // migration 0015
  "public.sales_reports", // migration 0014
  "public.tenants", // the catalog, migration 0008
  "staging.flat_sales",
  "staging.order_lines_2nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.sales_1nf",
];

/** Exactly what the connector may do, and nothing more (migration 0006). */
const EXPECTED_GRANTS = [
  "public.categories SELECT",
  "public.company_playbook SELECT", // plus INSERT and UPDATE on named columns only, checked below (migration 0012)
  "public.company_settings SELECT", // plus UPDATE on four columns only, checked below
  "public.customers SELECT",
  "public.events DELETE", // the clean-up deletes old events (migration 0016)
  "public.events INSERT", // plus UPDATE on published_at only, checked below
  "public.events SELECT",
  "public.import_rows INSERT", // a finished row is written once, never changed (migration 0013)
  "public.import_rows SELECT",
  "public.imports INSERT", // plus UPDATE on status and status_reason only (migration 0013)
  "public.imports SELECT",
  "public.order_items INSERT",
  "public.order_items SELECT",
  "public.orders INSERT",
  "public.orders SELECT",
  "public.policy_documents DELETE", // add_policy_document replaces a document (migration 0010)
  "public.policy_documents INSERT",
  "public.policy_documents SELECT",
  "public.policy_passages DELETE",
  "public.policy_passages INSERT",
  "public.policy_passages SELECT",
  "public.products SELECT",
  "public.sales_report_lines INSERT", // plus UPDATE on four measured columns only, checked below (migration 0014)
  "public.sales_report_lines SELECT",
  "public.sales_report_year_lines INSERT", // plus UPDATE on four measured columns only (migration 0015)
  "public.sales_report_year_lines SELECT",
  "public.sales_reports INSERT", // plus UPDATE on the run's own columns only, checked below (migration 0014)
  "public.sales_reports SELECT",
  "public.tenants SELECT", // read only: rows are written by the owner (migration 0008)
  "staging.flat_sales SELECT",
];

// How Postgres prints the policy expression back (migration 0007).
const POLICY = "(org_id = current_setting('app.tenant_id'::text, true))";

describe("the connector role", () => {
  it("can't bypass row-level security, and isn't a superuser or in neon_superuser", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolinherit, rolcanlogin,
                pg_has_role($1, 'neon_superuser', 'member') AS in_neon_superuser
         FROM pg_roles WHERE rolname = $1`,
        [CONNECTOR],
      ),
    );
    expect(rows).toEqual([
      {
        rolbypassrls: false,
        rolsuper: false,
        rolcreaterole: false,
        rolcreatedb: false,
        rolinherit: false,
        rolcanlogin: true,
        in_neon_superuser: false,
      },
    ]);
  });

  it("has exactly the table privileges the tools need", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ grant: string }>(
        `SELECT n.nspname || '.' || c.relname || ' ' || p.privilege AS "grant"
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(privilege)
         WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p', 'v', 'm')
           AND has_table_privilege($1, c.oid, p.privilege)
         ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(rows.map((r) => r.grant)).toEqual(EXPECTED_GRANTS);
  });

  it("may update only the settings values, never a settings row's company (migration 0009)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ column: string }>(
        `SELECT a.attname AS column
         FROM pg_attribute a
         WHERE a.attrelid = 'public.company_settings'::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
         ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(rows.map((r) => r.column)).toEqual([
      "currency",
      "fiscal_year_start_month",
      "sales_threshold",
      "updated_at",
      "updated_by",
    ]);
    await expect(
      asConnector("org-x", (db) => db.query(`UPDATE public.company_settings SET org_id = 'org-y' WHERE org_id = 'org-x'`)),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      asConnector("org-x", (db) => db.query(`INSERT INTO public.company_settings (org_id) VALUES ('org-x')`)),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("may update only the playbook values, never a playbook row's company, and may not delete one (migration 0012)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ column: string }>(
        `SELECT a.attname AS column
         FROM pg_attribute a
         WHERE a.attrelid = 'public.company_playbook'::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
         ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(rows.map((r) => r.column)).toEqual([
      "monthly_revenue_target",
      "product_terms",
      "signoff_steps",
      "updated_at",
      "updated_by",
    ]);
    await expect(
      asConnector("org-x", (db) => db.query(`UPDATE public.company_playbook SET org_id = 'org-y' WHERE org_id = 'org-x'`)),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      asConnector("org-x", (db) => db.query(`DELETE FROM public.company_playbook WHERE org_id = 'org-x'`)),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("may update only a report run's own columns, never its company, owner or year, and may not delete one (migration 0014)", async () => {
    const updatable = (table: string) =>
      withOwnerDb((db) =>
        db.query<{ column: string }>(
          `SELECT a.attname AS column
           FROM pg_attribute a
           WHERE a.attrelid = $2::regclass AND a.attnum > 0 AND NOT a.attisdropped
             AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
           ORDER BY 1`,
          [CONNECTOR, table],
        ),
      );
    expect((await updatable("public.sales_reports")).rows.map((r) => r.column)).toEqual([
      "approved_by",
      "current_step",
      "published_at",
      "status",
      "status_reason",
      "summary",
    ]);
    // The ledger's rows are upserted, so only the measured columns change: never the key.
    expect((await updatable("public.sales_report_lines")).rows.map((r) => r.column)).toEqual(["name", "orders", "revenue", "units"]);
    for (const table of ["sales_reports", "sales_report_lines"]) {
      await expect(
        asConnector("org-x", (db) => db.query(`UPDATE public.${table} SET org_id = 'org-y' WHERE org_id = 'org-x'`)),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        asConnector("org-x", (db) => db.query(`DELETE FROM public.${table} WHERE org_id = 'org-x'`)),
      ).rejects.toMatchObject({ code: "42501" });
    }
    await expect(
      asConnector("org-x", (db) => db.query(`UPDATE public.sales_reports SET created_by = 'someone' WHERE org_id = 'org-x'`)),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("may mark an event published and delete old ones, and may not change anything else about one (migration 0016)", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ column: string }>(
        `SELECT a.attname AS column
         FROM pg_attribute a
         WHERE a.attrelid = 'public.events'::regclass AND a.attnum > 0 AND NOT a.attisdropped
           AND has_column_privilege($1, a.attrelid, a.attnum, 'UPDATE')
         ORDER BY 1`,
        [CONNECTOR],
      ),
    );
    expect(rows.map((r) => r.column)).toEqual(["published_at"]);
    for (const column of ["org_id", "event_id", "data", "created_by"]) {
      await expect(
        asConnector("org-x", (db) => db.query(`UPDATE public.events SET ${column} = ${column} WHERE org_id = 'org-x'`)),
      ).rejects.toMatchObject({ code: "42501" });
    }
  });

  it("can't create a table in either schema", async () => {
    for (const schema of ["public", "staging"]) {
      await expect(
        asConnector(null, (db) => db.query(`CREATE TABLE ${schema}.sneaky (id int)`)),
      ).rejects.toMatchObject({ code: "42501" }); // insufficient_privilege
    }
  });
});

describe("TRUNCATE, which row-level security doesn't cover", () => {
  it("is allowed to neither the connector nor the owner on any business table", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query<{ who: string; table: string }>(
        `SELECT r.who, t AS "table"
         FROM unnest($1::text[]) AS t
         CROSS JOIN (VALUES ($2::text), (current_user::text)) AS r(who)
         WHERE has_table_privilege(r.who, t, 'TRUNCATE')`,
        [TENANT_TABLES, CONNECTOR],
      ),
    );
    expect(rows).toEqual([]);
  });

  it("is refused to the connector", async () => {
    await expect(asConnector(null, (db) => db.query(`TRUNCATE public.orders CASCADE`))).rejects.toMatchObject({
      code: "42501",
    });
  });
});

describe("row-level security", () => {
  it("is enabled and forced, with the one company policy, on every table in public and staging", async () => {
    // Every table, not a fixed list, so a table added by a later migration
    // without a policy fails here. schema_migrations is the runner's own
    // bookkeeping: it has no company and the connector can't read it.
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT n.nspname || '.' || c.relname AS "table",
                c.relrowsecurity AS enabled,
                c.relforcerowsecurity AS forced,
                EXISTS (SELECT 1 FROM pg_attribute a
                        WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped) AS has_org_id,
                (SELECT coalesce(json_agg(json_build_object(
                          'name', p.policyname, 'permissive', p.permissive, 'roles', p.roles,
                          'cmd', p.cmd, 'using', p.qual, 'check', p.with_check) ORDER BY p.policyname), '[]')
                 FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('r', 'p')
           AND NOT (n.nspname = 'public' AND c.relname = 'schema_migrations')
         ORDER BY 1`,
      ),
    );

    expect(rows.map((r) => r.table)).toEqual(TENANT_TABLES);
    for (const row of rows) {
      expect(row, row.table).toEqual({
        table: row.table,
        enabled: true,
        forced: true,
        has_org_id: true,
        policies: [
          { name: "tenant_isolation", permissive: "PERMISSIVE", roles: ["public"], cmd: "ALL", using: POLICY, check: POLICY },
        ],
      });
    }
  });
});

describe("the gaps row-level security doesn't close (book lesson 19.10)", () => {
  it("has no SECURITY DEFINER function in public or staging", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT n.nspname || '.' || p.proname AS fn
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef AND n.nspname IN ('public', 'staging')`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("has no materialized view, and no view that isn't security_invoker", async () => {
    const { rows } = await withOwnerDb((db) =>
      db.query(
        `SELECT n.nspname || '.' || c.relname AS relation, c.relkind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging')
           AND (c.relkind = 'm'
                OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))`,
      ),
    );
    expect(rows).toEqual([]);
  });
});
