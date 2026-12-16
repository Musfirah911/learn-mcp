-- 0008: the tenants catalog. One row per company: which tier it is in and,
-- for the enterprise tier, which Hyperdrive binding reaches its own database
-- (TENANCY.md section 2, book lesson 19.11).
--
-- The Worker reads a company's row on every request (resolveTenant) and the
-- tenant router connects to the database it names. A company with no row is
-- refused: nothing is served from a guess.
--
-- The catalog that counts lives in the shared database. Every tenant database
-- runs the same numbered migrations, so a dedicated database has this table
-- too, but it stays empty and nothing reads it there.
--
-- Rows are written only by the owner, through `npm run tenants:set`. The
-- connector may only read, and row-level security shows it only the row of
-- the company set for its transaction, so one company can't list the others
-- or learn where their data lives.

CREATE TABLE public.tenants (
  org_id     text PRIMARY KEY,
  tier       text NOT NULL,
  -- NULL for the shared tier. For the enterprise tier, a binding name such as
  -- HYPERDRIVE_ENTERPRISE_1. The Worker also checks it against its own fixed
  -- list (src/tenant/databases.ts), so this check is a first guard, not the only one.
  db_binding text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tenants_tier_known CHECK (tier IN ('shared', 'enterprise')),
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND db_binding IS NULL)
    OR (tier = 'enterprise' AND db_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,50}$')
  )
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON public.tenants TO stockroom_connector;

-- As in 0006: row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.tenants FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
