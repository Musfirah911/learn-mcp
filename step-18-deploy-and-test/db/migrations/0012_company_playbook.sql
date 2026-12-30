-- 0012: each company's sales playbook (SKILLS-PLAN.md), served as the
-- per-company company-playbook skill (Skills over MCP, step 10).
--
-- One row per company, keyed by org_id, under the same row-level security as
-- every business table. Everything here is plain data an admin typed in. The
-- skill renders it as quoted data, never as instructions to the model.
--
-- A company with no row has no playbook skill: it is not listed and cannot be
-- fetched (fail closed).

CREATE TABLE public.company_playbook (
  org_id                 text PRIMARY KEY,
  -- The company's monthly revenue target, in its settings currency. NULL = none set.
  monthly_revenue_target numeric(14, 2),
  -- The company's own product terms (discounts, returns, lead times). NULL = none set.
  product_terms          text,
  -- The steps to follow before a sales review is signed off, in order.
  signoff_steps          text[] NOT NULL DEFAULT '{}',
  updated_at             timestamptz NOT NULL DEFAULT now(),
  -- The user who last changed the playbook (Better Auth user ID).
  updated_by             text,
  CONSTRAINT company_playbook_target_range CHECK (monthly_revenue_target IS NULL OR (monthly_revenue_target >= 0 AND monthly_revenue_target <= 1000000000000)),
  CONSTRAINT company_playbook_terms_length CHECK (product_terms IS NULL OR char_length(product_terms) <= 1000),
  -- At most 8 steps. The tool limits each step to 200 characters.
  CONSTRAINT company_playbook_steps_count CHECK (cardinality(signoff_steps) <= 8)
);

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbook AS PERMISSIVE FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- As in 0009: the connector reads, inserts a company's first row, and changes
-- the value columns. It may not change org_id (column-level grant) and may not
-- delete rows.
GRANT SELECT ON public.company_playbook TO stockroom_connector;
GRANT INSERT (org_id, monthly_revenue_target, product_terms, signoff_steps, updated_at, updated_by)
  ON public.company_playbook TO stockroom_connector;
GRANT UPDATE (monthly_revenue_target, product_terms, signoff_steps, updated_at, updated_by)
  ON public.company_playbook TO stockroom_connector;

-- Row-level security doesn't cover TRUNCATE, so nobody may.
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, stockroom_connector, %I', current_user);
END
$$;
