-- 0007: which database holds each company's business data (TENANCY.md).
--
-- One row per company that is NOT on the default: a company with no row is
-- on the shared tier, so every new company starts there (book 19.7: "Start
-- every company in shared tables"). A company on the dedicated tier has its
-- own Neon project, reached through its own Hyperdrive binding, named here.
--
-- The tenant router (src/db.ts) reads this table from the SHARED database at
-- the start of every request, with the company set, so it is protected like
-- every other company table. The table also exists in each dedicated
-- database, because every tenant database gets the same migrations; there it
-- stays empty.
--
-- Only the owner (scripts/set-tier.ts) writes it. The connector may only
-- read, so no tool call can move a company to another database.

CREATE TABLE public.tenants (
  org_id           text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  tier             text NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  -- The Worker binding of the company's Hyperdrive config, e.g. HYPERDRIVE_RETAIL.
  database_binding text CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,40}$'),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company always names its database; a shared one never does.
  CHECK ((tier = 'shared') = (database_binding IS NULL))
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.tenants FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON public.tenants TO stockroom_connector;
REVOKE TRUNCATE ON public.tenants FROM PUBLIC, stockroom_connector, CURRENT_USER;
