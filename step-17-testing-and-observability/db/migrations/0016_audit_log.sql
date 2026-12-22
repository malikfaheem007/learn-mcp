-- 0016: the audit log (step 16).
--
-- One row per tool call and per MCP method that changes something
-- (events/subscribe, events/unsubscribe, tasks/update, tasks/cancel): who
-- (the user and the client app), what (the tool or method), when, how it
-- ended and how long it took. It answers "who did what" after an incident.
--
-- What is never here: the arguments, the result's text, tokens, names, email
-- addresses or any other personal data. user_id is the sign-in database's
-- opaque ID. So the log is safe to show an admin or an auditor, and a leak of
-- it gives away no secret.
--
-- The rows arrive through a queue (src/audit.ts), so a tool never waits for
-- this table. A message can be delivered twice; id is made by the tool call,
-- and (org_id, id) is the key, so the second copy is skipped.
--
-- Append only. The connector may insert and read, never change or delete:
-- a line someone could edit or remove proves nothing. How long rows are kept
-- (a year, SECURITY.md) is for the owner to enforce, not the connector.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction.

CREATE TABLE public.audit_log (
  org_id      text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  id          uuid NOT NULL,
  at          timestamptz NOT NULL,
  -- When the row was saved, which can be later than `at` if the queue had to
  -- wait for the database.
  saved_at    timestamptz NOT NULL DEFAULT clock_timestamp(),
  user_id     text NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  request_id  text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 100),
  -- The OAuth client the token was issued to (a URL for clients that use a
  -- Client ID Metadata Document), empty if the token named none.
  client_id   text NOT NULL CHECK (char_length(client_id) <= 200),
  action      text NOT NULL CHECK (action ~ '^[a-z_/]{1,64}$'),
  result      text NOT NULL CHECK (result IN ('ok', 'error', 'rate_limited', 'confirmation_needed', 'input_required', 'task_created')),
  duration_ms integer NOT NULL CHECK (duration_ms BETWEEN 0 AND 3600000),
  PRIMARY KEY (org_id, id)
);

-- "What happened in this company, newest first", and "what did this user do".
CREATE INDEX audit_log_by_time ON public.audit_log (org_id, at DESC);
CREATE INDEX audit_log_by_user ON public.audit_log (org_id, user_id, at DESC);

COMMENT ON TABLE public.audit_log IS 'One row per tool call and per state-changing MCP method: user, client, action, time, result. No arguments, results or personal data. Append only.';

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.audit_log FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON public.audit_log TO stockroom_connector;
REVOKE TRUNCATE ON public.audit_log FROM PUBLIC, stockroom_connector, CURRENT_USER;
