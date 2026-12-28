-- 0006: row-level security on every table that holds a company's rows.
--
-- Until now each query kept companies apart with its own WHERE org_id = $1.
-- One forgotten filter would show one company another's orders. From here
-- the database checks it too: every query sees, and may write, only the rows
-- of the company set for its transaction with
--   set_config('app.tenant_id', <company>, true)
-- which forTenant (src/db.ts) does from the verified token (lesson 19.8).
--
-- For each table:
--   ENABLE  turns the policies on.
--   FORCE   applies them to the table's owner too, not only to other roles.
--   One policy, for ALL commands and every role (no TO clause), with
--     USING      which existing rows a query may see, update or delete;
--     WITH CHECK which rows it may insert, or turn a row into by an update.
--   Both are the same rule, so a company can neither read nor write another
--   company's rows.
--
-- Failing closed: current_setting('app.tenant_id', true) is NULL when no
-- company is set, and org_id = NULL is never true, so a query that forgot to
-- set the company sees nothing and can write nothing.
--
-- On Neon, the owner role (neondb_owner) has BYPASSRLS, and BYPASSRLS skips
-- every policy, FORCE or not. That is why the Worker never connects as the
-- owner: it uses stockroom_connector (0005), which has NOBYPASSRLS, and the
-- tests check that on every run. The owner's scripts still set the company
-- (scripts/seed-my-company.ts), so they would also work for an owner without
-- BYPASSRLS. A later migration that changes rows must set it the same way.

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
      'CREATE POLICY company_rows ON %s FOR ALL
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- Row-level security doesn't apply to TRUNCATE, which empties a table for
    -- every company at once. The connector was never granted it; the owner
    -- gives up its own right here too (lesson 19.10).
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, stockroom_connector, CURRENT_USER', t);
  END LOOP;
END $$;

-- A function marked SECURITY DEFINER runs as its owner, here neondb_owner,
-- with BYPASSRLS: one such function the connector could call would skip every
-- policy above. There are none, and new functions the owner makes are not
-- callable by everyone by default. test/data-matrix.test.ts checks that the
-- connector can reach no SECURITY DEFINER function, no view without
-- security_invoker and no materialized view.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
