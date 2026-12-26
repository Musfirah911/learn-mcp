-- 0010: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- Adds the vector extension, each company's policy documents and their
-- passages, and a description (with its embedding) on every product. The
-- passages and vectors live in the same database, in the same rows, under the
-- same row-level security as the rest of the business data: the company and
-- the vector are on one row, never in a separate embeddings table, so a
-- search can't be filled with other companies' candidates.
--
-- Vectors are 1,024 numbers because the model is bge-m3 (@cf/baai/bge-m3).
-- Each row records which model made its vector (embedding_model), because
-- vectors from two models can't be compared. Search filters on it.
--
-- Every tenant database runs this file (`npm run neon:migrate:all`), so the
-- extension is created in the shared database and in each dedicated one.
-- The HNSW index is not here: it comes later (0011), after EXPLAIN shows
-- whether it is worth having at this size.

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document a company has uploaded, keyed by company first.
CREATE TABLE public.policy_documents (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  -- A short lower-case slug taken from the file name, such as "discounts".
  document_id text        NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text        NOT NULL CHECK (btrim(title) <> ''),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule (one numbered line of a policy), so a match, a citation
-- and an answer are all about the same thing.
CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL CHECK (org_id <> ''),
  document_id     text         NOT NULL,
  -- The line number in the source file, so an answer can cite "discounts, line 7".
  line            integer      NOT NULL CHECK (line >= 1),
  content         text         NOT NULL CHECK (btrim(content) <> ''),
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL CHECK (btrim(embedding_model) <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- Deleting a document removes its passages, and the company is in the key,
  -- so a passage can never point at another company's document.
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Product descriptions and their vectors. Nullable: a product has none until
-- one is written, and the vector is filled in by `npm run embed` (the Worker's
-- connector may only read products).
ALTER TABLE public.products
  ADD COLUMN description           text,
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_embedding_model text,
  -- A vector and the model that made it travel together.
  ADD CONSTRAINT products_embedding_has_model
    CHECK ((description_embedding IS NULL) = (description_embedding_model IS NULL));

-- Row-level security exactly as in 0007 and 0009: ENABLE and FORCE, with USING
-- (which rows a query may see) and WITH CHECK (which rows it may write) on the
-- company set for this transaction. No company set means no rows: fail closed.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.policy_documents', 'public.policy_passages'] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t);
  END LOOP;
END
$$;

-- The connector searches the policies and, for an admin replacing a document,
-- deletes the old version and inserts the new one. It may not UPDATE them.
-- products stays read-only for it: its vectors are written by the owner script.
GRANT SELECT, INSERT, DELETE ON public.policy_documents, public.policy_passages TO stockroom_connector;

-- As in 0006, 0008 and 0009: row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format(
    'REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, stockroom_connector, %I',
    current_user);
END
$$;

-- One plain sentence per sample product, for the demo company. The company is
-- set for this transaction, so row-level security lets the update through
-- without relying on the owner's BYPASSRLS. A dedicated database has no demo
-- products, so this changes nothing there; seed.ts copies descriptions to any
-- company seeded from the demo later.
SELECT set_config('app.tenant_id', 'org_demo', true);

UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Claw Hammer 16 oz',             'A steel claw hammer with a 16 oz head for driving and pulling nails.'),
  ('Screwdriver Set (6 pc)',        'Six screwdrivers in flat and cross-head sizes for everyday repairs.'),
  ('Adjustable Wrench 10 in',       'A 10 inch wrench whose jaw opens to fit different nut and bolt sizes.'),
  ('Tape Measure 5 m',              'A 5 metre retractable steel tape for measuring lengths and rooms.'),
  ('Cordless Drill 18V',            'A battery-powered 18 volt drill for making holes and driving screws without a cable.'),
  ('Angle Grinder 115 mm',          'A corded 115 mm grinder for cutting and smoothing metal, tile and stone.'),
  ('Jigsaw 650W',                   'A 650 watt electric saw with a thin blade for cutting curves in wood and sheet material.'),
  ('LED Bulb 9W (10 pack)',         'Ten energy-saving 9 watt LED light bulbs that last far longer than old filament bulbs.'),
  ('Extension Cord 5 m',            'A 5 metre mains cable with a socket, for plugging in tools and lamps away from the wall.'),
  ('Wall Switch (single)',          'A single wall switch that turns one light or circuit on and off.'),
  ('PVC Pipe 1/2 in x 3 m',         'A 3 metre length of half-inch plastic pipe for carrying cold water.'),
  ('Ball Valve 1/2 in',             'A half-inch lever valve that shuts off the water in a pipe with a quarter turn.'),
  ('Teflon Tape (10 rolls)',        'Ten rolls of thin white tape wrapped on pipe threads to stop leaks.'),
  ('Interior Emulsion 4 L (White)', 'Four litres of white water-based paint for walls and ceilings indoors.'),
  ('Paint Roller Kit 9 in',         'A 9 inch roller with a handle and tray for painting walls quickly.')
) AS d (name, description)
WHERE p.org_id = 'org_demo' AND p.name = d.name;
