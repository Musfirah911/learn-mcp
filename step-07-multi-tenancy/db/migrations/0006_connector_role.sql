-- 0006: a least-privilege role for the Worker.
--
-- Until now the Worker connected as the branch's owner (neondb_owner). That
-- role is a member of neon_superuser, which has BYPASSRLS: row-level security
-- (migration 0007) would never apply to it. So the Worker gets its own role,
-- made here in SQL rather than in the Neon console, because a role made in the
-- console or the API joins neon_superuser too (https://neon.com/docs/manage/roles).
--
-- The connector role can read the business tables and add orders, and nothing
-- else: no schema changes, no UPDATE or DELETE (no tool needs them yet), no
-- TRUNCATE, and no access to the 1NF/2NF teaching tables or schema_migrations.
--
-- No password here: a migration is committed, and a password must never be.
-- `npm run neon:connector` sets one per branch (roles and passwords belong to
-- a Neon branch). The test setup sets its own on each throwaway branch.

DO $$
BEGIN
  -- A branch made from one that already ran this migration (a test branch)
  -- already has the role, so create it only if it is missing. Every attribute
  -- is spelled out, though most are Postgres's defaults, so a reader sees the
  -- whole promise. They are set here, once: the owner isn't a real superuser,
  -- so it may not ALTER some of them later (SUPERUSER, for one). The roles test
  -- and `npm run neon:connector` both refuse a role whose attributes are wrong.
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
  END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_connector', current_database());
END
$$;

-- Nobody but the owner creates tables. (Postgres 15+ already does this for
-- public; staging needs it said, and saying it twice is harmless.)
REVOKE CREATE ON SCHEMA public  FROM PUBLIC;
REVOKE CREATE ON SCHEMA staging FROM PUBLIC;
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- Exactly what the tools need.
GRANT SELECT         ON public.customers, public.categories, public.products TO stockroom_connector;
GRANT SELECT, INSERT ON public.orders, public.order_items                    TO stockroom_connector;
GRANT SELECT         ON staging.flat_sales                                   TO stockroom_connector; -- compare_designs

-- Row-level security doesn't apply to TRUNCATE, so no role may truncate a
-- business table, not even the owner (who could grant it back, but only on
-- purpose, in a migration that a review would see).
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_connector, %I', t, current_user);
  END LOOP;
END
$$;
