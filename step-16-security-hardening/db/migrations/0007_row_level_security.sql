-- 0007: row-level security on every table that holds a company's rows
-- (book lessons 19.8 and 19.9).
--
-- The tools already filter on org_id. These policies are the second guard: if
-- a query ever forgets its filter, Postgres itself still hides other
-- companies' rows.
--
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, so no role we connect as
--           skips them by accident. (A role with BYPASSRLS, such as one in
--           neon_superuser, still skips them: that is why the Worker connects
--           as stockroom_connector, which has NOBYPASSRLS, from 0006.)
--   USING       which existing rows a query may see, update or delete.
--   WITH CHECK  which rows a query may write.
--
-- current_setting('app.tenant_id', true) is the company set for this
-- transaction by forTenant() in src/db/client.ts. With no company set it is
-- null, `org_id = null` is never true, and the query sees nothing: it fails
-- closed. The policy is for every role (PUBLIC), not only the connector, so
-- the scripts that seed data set the company the same way.
--
-- The staging tables get exactly the same policy. The connector can only read
-- flat_sales today, but a grant added later must not open another company's
-- rows with it.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.customers', 'public.categories', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.sales_1nf', 'staging.orders_2nf', 'staging.products_2nf', 'staging.order_lines_2nf'
  ] LOOP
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
