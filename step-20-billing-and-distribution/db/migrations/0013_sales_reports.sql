-- 0013: yearly sales reports (step 13, Cloudflare Workflows).
--
-- One row per report run. The run's work is done by a Workflow
-- (src/report-workflow.ts), and its ID is the Workflow instance's ID too.
--
-- Why the report and its status are here, and not only in the Workflow:
--   - Cloudflare deletes a finished run's state after a few days (3 on the
--     free plan). A published report must outlive that.
--   - A Workflow instance knows nothing about companies. Looking a run up here
--     first, under row-level security, is what stops one company from reaching
--     another's run.
--
-- Every status is listed now, including the approval ones the Workflow starts
-- to use in a later change, because a migration that has run is never edited.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction. The connector may not delete.

CREATE TABLE public.reports (
  org_id       text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  report_id    uuid NOT NULL,
  -- The member who asked for it (a Better Auth user ID). The Workflow checks
  -- that they are still a member before every step that touches data.
  started_by   text NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- The calendar year it covers, January to December.
  year         smallint NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  --   building           the Workflow is reading orders and adding them up
  --   awaiting_approval  the report is saved, and waits for an admin
  --   published          an admin approved it: the whole company may read it
  --   refused            stopped: someone lost the right it depended on
  --   expired            stopped: nobody approved it in time
  --   failed             stopped: it couldn't be built
  status       text NOT NULL DEFAULT 'building'
               CHECK (status IN ('building', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- How far the reading is, for get_report_status. pages_total is empty until
  -- the Workflow has counted the year's orders.
  pages_done   smallint NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  pages_total  smallint CHECK (pages_total > 0),
  -- The finished report: totals, months, top products and customers.
  summary      jsonb CHECK (jsonb_typeof(summary) = 'object'),
  -- Why it was stopped, in the server's own words. Empty otherwise.
  reason       text CHECK (char_length(reason) BETWEEN 1 AND 300),
  -- The admin whose approval published it.
  approved_by  text CHECK (approved_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK (pages_done <= coalesce(pages_total, 0)),
  CHECK ((status IN ('refused', 'expired', 'failed')) = (reason IS NOT NULL)),
  CHECK ((status = 'published') = (approved_by IS NOT NULL)),
  CHECK (status NOT IN ('awaiting_approval', 'published') OR summary IS NOT NULL)
);

-- One unfinished report per person and year. A model may call the start tool
-- again after a timeout; this makes the second call find the first run,
-- whatever the code does.
CREATE UNIQUE INDEX reports_one_unfinished ON public.reports (org_id, started_by, year)
  WHERE status IN ('building', 'awaiting_approval');
-- "My latest report".
CREATE INDEX reports_by_user ON public.reports (org_id, started_by, created_at DESC);

COMMENT ON TABLE public.reports IS 'One yearly sales report: who asked for it, how far it is, and the finished figures.';

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.reports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.reports TO stockroom_connector;
REVOKE TRUNCATE ON public.reports FROM PUBLIC, stockroom_connector, CURRENT_USER;
