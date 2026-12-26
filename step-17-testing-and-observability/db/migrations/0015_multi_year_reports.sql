-- 0015: reports that cover more than one year (step 14, MCP Tasks).
--
-- Additive only: one new column that may be empty and one new table. Nothing
-- existing is changed, renamed or dropped, and no row is rewritten. That
-- matters because the live Workers of steps 11 to 13 read the same branch and
-- must keep working without knowing any of this exists.
--
--   sales_reports.end_year   the last year a report covers. NULL means the
--                            report covers `year` alone, which is every report
--                            steps 13 and earlier ever wrote, so their rows
--                            and code are untouched.
--   sales_report_year_lines  the ledger for a report covering several years.
--                            sales_report_lines is keyed by month 1 to 12 only,
--                            so January 2024 and January 2025 would collide
--                            there; this table adds the year to the key.
--                            Single-year reports keep using sales_report_lines.

ALTER TABLE public.sales_reports
  ADD COLUMN end_year integer CHECK (end_year IS NULL OR (end_year > year AND end_year <= 2100));

CREATE TABLE public.sales_report_year_lines (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  report_id  uuid          NOT NULL,
  year       integer       NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- 1 to 12.
  month      integer       NOT NULL CHECK (month BETWEEN 1 AND 12),
  -- month: the month's own totals (key ''). product and customer: one row each
  -- that sold in the month, key being its ID. The same meaning as sales_report_lines.
  kind       text          NOT NULL CHECK (kind IN ('month', 'product', 'customer')),
  key        text          NOT NULL,
  name       text          NOT NULL,
  orders     integer       NOT NULL CHECK (orders >= 0),
  units      integer       NOT NULL CHECK (units >= 0),
  revenue    numeric(14,2) NOT NULL CHECK (revenue >= 0),
  PRIMARY KEY (org_id, report_id, year, month, kind, key),
  FOREIGN KEY (org_id, report_id) REFERENCES public.sales_reports (org_id, report_id) ON DELETE CASCADE
);

ALTER TABLE public.sales_report_year_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_year_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_report_year_lines AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector writes end_year only when it INSERTs a report (table-level
-- INSERT, granted in 0014), never afterwards, so it gets no UPDATE on it.

-- The same rights as sales_report_lines: insert, and upsert the measured
-- columns so a retried step writes the same rows. Never delete.
GRANT SELECT, INSERT ON public.sales_report_year_lines TO stockroom_connector;
GRANT UPDATE (name, orders, units, revenue) ON public.sales_report_year_lines TO stockroom_connector;

-- Row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.sales_report_year_lines FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
