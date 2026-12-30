-- 0013: bulk order imports (step 12, Cloudflare Queues).
--
-- Additive only: two new tables, nothing existing is changed. That matters
-- here because earlier steps' Workers read the same database and must keep
-- working without knowing these tables exist.
--
--   imports      one row per bulk_import_orders call: who started it and how
--                many rows it has.
--   import_rows  one row per CSV row the queue consumer has finished, done or
--                failed. Its primary key (org_id, import_id, row_no) is what
--                makes the consumer idempotent: a message delivered twice
--                finds its rows already here and changes nothing.
--
-- Progress is counted from import_rows, never kept in a counter, so a retried
-- message can't count a row twice.

CREATE TABLE public.imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  -- Made by the tool (crypto.randomUUID()), returned to the model at once.
  import_id      uuid        NOT NULL,
  -- The user who started the import (Better Auth user ID).
  created_by     text        NOT NULL CHECK (created_by <> ''),
  total_rows     integer     NOT NULL CHECK (total_rows > 0),
  -- queued:  its messages are on the queue (finished once every row is in import_rows).
  -- refused: the consumer stopped it, because its starter lost the right to import.
  -- failed:  its messages could not be put on the queue, so nothing will run.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'refused', 'failed')),
  -- Why it was refused or failed, in words a user can read. NULL while queued.
  status_reason  text        CHECK (status_reason IS NULL OR char_length(status_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE public.import_rows (
  org_id     text    NOT NULL CHECK (org_id <> ''),
  import_id  uuid    NOT NULL,
  -- The row's place in the CSV: 1 is the first row after the header.
  row_no     integer NOT NULL CHECK (row_no > 0),
  -- The order number the row named, kept so a failure can be found in the file.
  order_no   text,
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  -- Why the row failed. NULL when done.
  reason     text    CHECK (reason IS NULL OR char_length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE
);

-- "This user's latest imports", for get_import_status.
CREATE INDEX imports_created_idx ON public.imports (org_id, created_by, created_at DESC);

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector starts an import and may later change only its status. It
-- records finished rows and never changes or deletes one: a row's outcome is
-- written once.
GRANT SELECT, INSERT ON public.imports TO stockroom_connector;
GRANT UPDATE (status, status_reason) ON public.imports TO stockroom_connector;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_connector;

-- Row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
