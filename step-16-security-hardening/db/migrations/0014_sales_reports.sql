-- 0014: sales reports (step 13, Cloudflare Workflows).
--
-- Additive only: two new tables, nothing existing is changed. That matters
-- here because earlier steps' Workers read the same database and must keep
-- working without knowing these tables exist.
--
--   sales_reports       one row per generate_sales_report run. Its report_id IS
--                       the Workflow instance ID. Finished instances are kept
--                       by Workflows for only a few days, so this row, not the
--                       instance, is the permanent record of the run.
--   sales_report_lines  the ledger the run's steps write as they go: one row per
--                       month, per product and per customer. A step that runs
--                       twice upserts the same keys, so a retry gives the same
--                       rows. Steps hand each other only small totals; the data
--                       itself lives here (a Workflow step result is capped).
--
-- The finished report (a few KB of totals and top-10 lists) is sales_reports.summary.

CREATE TABLE public.sales_reports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  -- Made by the tool (crypto.randomUUID()) and used as the Workflow instance ID.
  report_id      uuid        NOT NULL,
  -- The user who started the run (Better Auth user ID).
  created_by     text        NOT NULL CHECK (created_by <> ''),
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running:           the steps are loading months and adding them up.
  -- awaiting_approval: the report is built and waits for an admin's approval.
  -- published:         approved, and both people still had the right at that moment.
  -- refused:           stopped because the starter or the approver lost the right.
  -- failed:            a step ran out of retries, or the run could not be started.
  -- expired:           nobody approved in time.
  status         text        NOT NULL DEFAULT 'running'
                             CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'expired')),
  -- The step the run is at (or was at when it stopped), for get_report_status.
  current_step   text        NOT NULL DEFAULT 'starting' CHECK (char_length(current_step) <= 100),
  -- Why it was refused, failed or expired, in words a user can read. NULL otherwise.
  status_reason  text        CHECK (status_reason IS NULL OR char_length(status_reason) <= 300),
  -- The finished report. NULL until the last month is added up.
  summary        jsonb,
  -- The admin who approved it (Better Auth user ID), once published.
  approved_by    text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  PRIMARY KEY (org_id, report_id)
);

CREATE TABLE public.sales_report_lines (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  report_id  uuid          NOT NULL,
  -- 1 to 12.
  month      integer       NOT NULL CHECK (month BETWEEN 1 AND 12),
  -- month: the month's own totals (key ''). product and customer: one row each
  -- that sold in the month, key being its ID.
  kind       text          NOT NULL CHECK (kind IN ('month', 'product', 'customer')),
  key        text          NOT NULL,
  -- A copy of the name when the month was added up, so the report doesn't change if a name does.
  name       text          NOT NULL,
  orders     integer       NOT NULL CHECK (orders >= 0),
  units      integer       NOT NULL CHECK (units >= 0),
  revenue    numeric(14,2) NOT NULL CHECK (revenue >= 0),
  PRIMARY KEY (org_id, report_id, month, kind, key),
  FOREIGN KEY (org_id, report_id) REFERENCES public.sales_reports (org_id, report_id) ON DELETE CASCADE
);

-- "This company's latest reports", for get_report_status.
CREATE INDEX sales_reports_created_idx ON public.sales_reports (org_id, created_at DESC);

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_reports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.sales_report_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_report_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_report_lines AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector starts a report and may later change only the columns a run
-- moves: its status, step, reason, summary and approval. It never changes who
-- started it, the year or the ID, and never deletes a report.
GRANT SELECT, INSERT ON public.sales_reports TO stockroom_connector;
GRANT UPDATE (status, current_step, status_reason, summary, approved_by, published_at)
  ON public.sales_reports TO stockroom_connector;

-- A step that runs twice must write the same rows, which is an upsert
-- (ON CONFLICT DO UPDATE), so the connector may update the measured columns,
-- and only those. It never deletes a line.
GRANT SELECT, INSERT ON public.sales_report_lines TO stockroom_connector;
GRANT UPDATE (name, orders, units, revenue) ON public.sales_report_lines TO stockroom_connector;

-- Row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.sales_reports, public.sales_report_lines FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
