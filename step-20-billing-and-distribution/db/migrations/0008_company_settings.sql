-- 0008: each company's own settings (book lesson 19.11, TENANCY.md).
--
-- One row per company. There is no shared default row: a company without a
-- row has no settings yet, and get_company_settings says so instead of
-- quietly using another company's values. An admin creates the row with
-- update_company_settings.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction. The connector may read, insert and
-- update (update_company_settings), but not delete or truncate.
--
-- Workers KV caches a company's row under org:<orgId>:settings; Neon stays
-- the source of truth.

CREATE TABLE public.company_settings (
  org_id                  text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- An ISO 4217 currency code, such as PKR or USD.
  currency                char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's financial year starts: 1 = January ... 12 = December.
  fiscal_year_start_month smallint NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- The order total, in the company's currency, from which an order counts
  -- as a large sale.
  sales_threshold         numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  -- The user who last changed them (a Better Auth user ID).
  updated_by              text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,100}$')
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.company_settings FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_connector;
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, stockroom_connector, CURRENT_USER;
