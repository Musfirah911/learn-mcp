-- 0016: events (step 15, the MCP Events extension).
--
-- Additive only: one new table, nothing existing is changed. That matters
-- here because the live Workers of steps 10 to 14 read the same branch and
-- must keep working without knowing this table exists.
--
-- public.events is two things at once:
--   - the transactional outbox: the order and its event are written in the
--     SAME transaction, so a rolled-back order leaves no event, and an event
--     whose queue message was lost can be found again (published_at IS NULL);
--   - the recent-events log that poll and list_recent_events read.
--
-- It holds small payloads only (IDs, totals, a customer name), never a full
-- record, and old rows are deleted in batches (src/events/): orders after 7
-- days, targets after 40. Neon's free plan has 1 GB per project, so this
-- table is kept small on purpose.

CREATE TABLE public.events (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- Stable per upstream fact, such as evt_order_<order_id>, so recording the
  -- same event twice is a no-op (the primary key) and every delivery of it,
  -- in every mode and every retry, carries the same ID.
  event_id     text        NOT NULL CHECK (event_id <> '' AND char_length(event_id) <= 100),
  -- The poll cursor: events are read "after seq N". Assigned by Postgres; the
  -- writer takes a per-company lock first so seq follows commit order.
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- The event's payload: IDs and totals only, never personal data. Capped so a
  -- bug can't fill the database.
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  -- The user whose action caused it (Better Auth user ID), for the tenant envelope.
  created_by   text        NOT NULL CHECK (created_by <> ''),
  -- The request that caused it, so its log lines join up.
  request_id   uuid        NOT NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- NULL until the queue consumer has handed the event to every subscriber.
  -- Rows that stay NULL are put on the queue again, so a failed send after the
  -- commit never loses an event.
  published_at timestamptz,
  PRIMARY KEY (org_id, event_id)
);

-- "This company's events after cursor N", for poll, replay and list_recent_events.
CREATE INDEX events_org_seq_idx ON public.events (org_id, seq);

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.events AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector records events, reads them, marks them published and deletes
-- old ones (the clean-up). It changes nothing else about an event: a recorded
-- event's ID, payload and owner never change. The identity column needs no
-- separate grant.
GRANT SELECT, INSERT, DELETE ON public.events TO stockroom_connector;
GRANT UPDATE (published_at) ON public.events TO stockroom_connector;

-- Row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.events FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
