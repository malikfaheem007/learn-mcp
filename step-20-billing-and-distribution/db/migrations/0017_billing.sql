-- 0017: billing (step 20).
--
-- Which plan each company is on, and the two records the Stripe webhook needs
-- to change it safely. The plans themselves (prices and monthly limits) are in
-- the code, src/plans.ts; this database only says who is on which.
--
-- Payment happens outside the chat, on Stripe's own Checkout page. Stripe then
-- calls POST /stripe/webhook. That request has no signed-in user and no
-- company, so the webhook finds the company ONLY through a Checkout session
-- this server created for it (billing_checkout_sessions), never through
-- metadata or anything else the event carries.
--
-- Used in the shared database only (src/db.ts forBilling), even for a company
-- on the dedicated tier, like the tenants table. migrate-all creates the
-- tables in every tenant database anyway, so all databases keep one schema.

-- One row per company that has ever started a checkout. No row means Free.
CREATE TABLE public.billing_accounts (
  org_id                 text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  plan                   text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team')),
  -- Stripe's subscription status (active, past_due, canceled, ...), or none.
  status                 text NOT NULL DEFAULT 'none' CHECK (status ~ '^[a-z_]{1,30}$'),
  stripe_customer_id     text CHECK (stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,100}$'),
  stripe_subscription_id text UNIQUE CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
  current_period_end     timestamptz,
  -- The creation time of the newest Stripe event applied. An event older than
  -- this arrives late and is ignored, so it can't undo a newer change.
  last_event_at          timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- Every Checkout session the server created, and for which company. The
-- session ID is Stripe's (cs_...), made on the server for a signed-in owner
-- or admin (the upgrade_plan tool), so it is the webhook's link back to the
-- company. Once paid, the subscription ID is recorded too, for the
-- subscription events that follow.
CREATE TABLE public.billing_checkout_sessions (
  session_id             text PRIMARY KEY CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,200}$'),
  org_id                 text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  plan                   text NOT NULL CHECK (plan IN ('pro', 'team')),
  created_by             text NOT NULL CHECK (created_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  created_at             timestamptz NOT NULL DEFAULT now(),
  stripe_subscription_id text UNIQUE CHECK (stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,100}$'),
  completed_at           timestamptz
);
CREATE INDEX billing_checkout_sessions_by_org ON public.billing_checkout_sessions (org_id, created_at DESC);

-- Every Stripe event already handled. Stripe delivers at least once, so the
-- same event can come twice; its ID is the key, and the second copy changes
-- nothing. Append only.
CREATE TABLE public.billing_events (
  event_id     text PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,100}$'),
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  type         text NOT NULL CHECK (type ~ '^[a-z_.]{1,100}$'),
  created      timestamptz NOT NULL,
  -- applied, or why not (stale, other_subscription, not_paid).
  outcome      text NOT NULL CHECK (outcome ~ '^[a-z_]{1,30}$'),
  processed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.billing_accounts IS 'Which plan each company is on (step 20). Changed only by the Stripe webhook.';
COMMENT ON TABLE public.billing_checkout_sessions IS 'Checkout sessions the server created, and for which company: the webhook''s only way back to a company.';
COMMENT ON TABLE public.billing_events IS 'Stripe events already handled, so each is applied once. Append only.';

-- Row-level security, forced, with the one company rule, as on every table.
ALTER TABLE public.billing_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.billing_accounts FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.billing_checkout_sessions FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The one exception (TENANCY.md, SECURITY.md): the webhook's lookup. It runs
-- with no company set, so the rule above hides every row. This second policy
-- shows a row only to a transaction that has named its exact session ID (or
-- subscription ID) in app.stripe_session (or app.stripe_subscription), which
-- only src/db.ts's billingCompanyOf sets, and only to read: it gives no
-- INSERT, UPDATE or DELETE. A transaction that names nothing sees nothing:
-- an unset setting is NULL or '', and the CHECKs above keep both IDs from
-- ever being ''. It returns one company, the one that session was made for,
-- and the webhook then sets that company with the usual helper before it
-- changes anything. A policy instead of a SECURITY DEFINER function, because
-- the connector may call no such function (test/data-matrix.test.ts).
CREATE POLICY webhook_lookup ON public.billing_checkout_sessions FOR SELECT
  USING (
    session_id = current_setting('app.stripe_session', true)
    OR stripe_subscription_id = current_setting('app.stripe_subscription', true)
  );

ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.billing_events FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads and writes what the tool and the webhook need, and
-- deletes nothing: a payment record someone could remove proves nothing.
GRANT SELECT, INSERT, UPDATE ON public.billing_accounts TO stockroom_connector;
GRANT SELECT, INSERT ON public.billing_checkout_sessions TO stockroom_connector;
GRANT UPDATE (stripe_subscription_id, completed_at) ON public.billing_checkout_sessions TO stockroom_connector;
GRANT SELECT, INSERT ON public.billing_events TO stockroom_connector;
REVOKE TRUNCATE ON public.billing_accounts, public.billing_checkout_sessions, public.billing_events FROM PUBLIC, stockroom_connector, CURRENT_USER;
