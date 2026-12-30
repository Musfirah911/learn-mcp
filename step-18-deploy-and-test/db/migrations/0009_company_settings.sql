-- 0009: each company's own settings (TENANCY.md section 4.3, book lesson 19.11).
--
-- One row per company, keyed by org_id, under the same row-level security as
-- every business table. There is no shared default row that companies fall
-- back to: a company with no row is refused by the settings tools (fail
-- closed), and `npm run tenants:set` creates the row when a company is
-- onboarded, in the database the company's data lives in.
--
-- The column defaults below are only what a new row starts with. Stored
-- amounts are not converted when an admin changes the currency.

CREATE TABLE public.company_settings (
  org_id                  text PRIMARY KEY,
  -- ISO 4217 code the company reports in, such as USD or PKR.
  currency                text NOT NULL DEFAULT 'USD',
  -- The month (1 = January) the company's fiscal year starts in.
  fiscal_year_start_month smallint NOT NULL DEFAULT 1,
  -- An order total at or above this, in the company's currency, counts as a
  -- large sale. 0 means no threshold has been chosen.
  sales_threshold         numeric(14, 2) NOT NULL DEFAULT 0,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The user who last changed the settings (Better Auth user ID), or NULL for
  -- the row onboarding created.
  updated_by              text,
  CONSTRAINT company_settings_currency_iso CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT company_settings_month_range CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  CONSTRAINT company_settings_threshold_positive CHECK (sales_threshold >= 0)
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads settings and changes the four values an admin may
-- change. It may not insert or delete rows (onboarding does that, as the
-- owner), and it may not change org_id: a column-level grant, so even a bug
-- in the UPDATE can't move a row to another company.
GRANT SELECT ON public.company_settings TO stockroom_connector;
GRANT UPDATE (currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
  ON public.company_settings TO stockroom_connector;

-- As in 0006 and 0008: row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;

-- Every company already onboarded in the shared tier gets its row now, with
-- the defaults. This runs as the owner, who bypasses row-level security, so
-- it sees every catalog row. In a dedicated database the catalog is empty and
-- this adds nothing: its company gets its row from `npm run tenants:set`.
INSERT INTO public.company_settings (org_id)
SELECT org_id FROM public.tenants WHERE tier = 'shared'
ON CONFLICT (org_id) DO NOTHING;
