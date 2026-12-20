-- 0015: the event outbox (step 15, the MCP Events extension).
--
-- One row per event: order.created for every new order, and
-- sales.threshold_reached when a calendar month's sales reach the monthly
-- target an admin set in the company playbook (company_playbook.monthly_target).
--
-- The row is written in the SAME transaction as the order that caused it
-- (the transactional outbox pattern), so:
--   - an order that is rolled back leaves no event behind, and
--   - an order that commits always has its event, even if telling the
--     delivery queue about it fails a moment later. The queue message only
--     says "this company has new events"; the outbox is the record.
--
-- seq is the event's place in its company's stream (1, 2, 3 ...), and it is
-- the cursor clients poll and resume from. It is counted per company, under
-- the same per-company lock that hands out order numbers
-- (src/create-order.ts), so a company's events commit in seq order: a client
-- that has read up to 40 can never miss a 39 that commits later. Counting
-- per company also means a cursor tells a company nothing about how busy
-- other companies are, as one sequence for the whole table would.
--
-- The tenant envelope travels with each event: org_id, and the user_id and
-- request_id of the call that caused it. They stay in the server. The payload
-- (data) that subscribers receive names no company and no user.
--
-- Append only. The connector may read and insert, never change or delete:
-- an event that happened stays happened. How far each webhook subscriber has
-- got is kept with its subscription (src/company-events.ts), not here.
-- Events older than 30 days are no longer delivered or replayed
-- (src/event-outbox.ts); removing old rows is a job for the owner, not the
-- connector.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction.

CREATE TABLE public.event_outbox (
  org_id      text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  seq         bigint NOT NULL CHECK (seq > 0),
  -- Sent to subscribers as evt_<event_id>. The same on every delivery and
  -- retry, so a subscriber that gets an event twice can drop the copy.
  event_id    uuid NOT NULL DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The payload, checked against the event's schema before it is written
  -- (src/events.ts). Small by design.
  data        jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 2048),
  -- The rest of the tenant envelope: who caused the event, and in which
  -- request, so a delivery can be traced back to the call.
  user_id     text NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  request_id  text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 100),
  -- sales.threshold_reached only: the month (its first day) and the target
  -- it reached, so the same crossing can never be written twice.
  month       date CHECK (extract(day FROM month) = 1),
  threshold   numeric(14, 2) CHECK (threshold >= 0),
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id),
  CHECK ((name = 'sales.threshold_reached') = (month IS NOT NULL)),
  CHECK ((month IS NULL) = (threshold IS NULL))
);

-- At most one threshold event per company, month and target. The code checks
-- first (under the lock); this is the backstop.
CREATE UNIQUE INDEX event_outbox_one_crossing ON public.event_outbox (org_id, month, threshold)
  WHERE name = 'sales.threshold_reached';
-- "Events since this time", for maxAgeMs and the 30-day limit.
CREATE INDEX event_outbox_by_time ON public.event_outbox (org_id, occurred_at);

COMMENT ON TABLE public.event_outbox IS 'Every event a company''s subscribers can receive (order.created, sales.threshold_reached), written in the same transaction as the change that caused it. Append only.';

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.event_outbox FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON public.event_outbox TO stockroom_connector;
REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, stockroom_connector, CURRENT_USER;
