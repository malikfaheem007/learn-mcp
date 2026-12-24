-- 0014: reports over a run of months, and the statuses a task needs (step 14,
-- the MCP Tasks extension).
--
-- Step 13 built reports for one calendar year. Step 14's generate_sales_report
-- covers any run of whole months, up to 24 of them, and a report longer than
-- 12 months first asks the person who started it to confirm. So a report now
-- covers EITHER a calendar year (year, as before) OR a period (period_start to
-- period_end), never both. A period that is exactly a calendar year is stored
-- as that year, so the same question asked through either tool is one report.
--
-- No company's rows are changed here: step 13's reports keep their year, and
-- the new columns stay empty for them. So, unlike a migration that rewrites
-- rows, this one needs no company set (see 0006).
--
-- Two new statuses, both added now, because a migration that has run is never
-- edited:
--   awaiting_confirmation  longer than 12 months: waits for the person who
--                          started it to confirm before reading any orders
--   cancelled              stopped by that person (tasks/cancel), because they
--                          said no or never answered, or because they left the
--                          company while it waited
-- orders_total is how many orders the report covers, counted by its first
-- step, so the confirmation can say how big the report is.

ALTER TABLE public.reports
  ALTER COLUMN year DROP NOT NULL,
  ADD COLUMN period_start date,
  ADD COLUMN period_end   date,
  ADD COLUMN orders_total integer CHECK (orders_total >= 0),
  -- Whole months: from the first day of one month to the last day of another,
  -- at most 24 months, and never exactly one calendar year (that is a year).
  -- Date arithmetic only, so the check never depends on the time zone.
  ADD CONSTRAINT reports_period_months CHECK (
        extract(day FROM period_start) = 1
    AND extract(day FROM period_end + 1) = 1
    AND period_end > period_start
    AND period_end < period_start + interval '24 months'
    AND NOT (extract(month FROM period_start) = 1 AND period_end = period_start + interval '1 year - 1 day')),
  -- A year or a period, never both and never neither.
  ADD CONSTRAINT reports_year_or_period CHECK (
        (year IS NULL) = (period_start IS NOT NULL)
    AND (period_start IS NULL) = (period_end IS NULL)),
  DROP CONSTRAINT reports_status_check,
  ADD CONSTRAINT reports_status_check CHECK (status IN (
    'building', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'expired', 'failed', 'cancelled')),
  -- Every way of stopping, cancelled included, says why. (0013's version of
  -- this check, without cancelled, was named reports_check1 by Postgres.)
  DROP CONSTRAINT reports_check1,
  ADD CONSTRAINT reports_reason_when_stopped CHECK (
    (status IN ('refused', 'expired', 'failed', 'cancelled')) = (reason IS NOT NULL));

-- One unfinished report per person and question, as in 0013, now for a year
-- or a period, and counting a report that waits for confirmation as
-- unfinished. Dropping an index removes no data.
DROP INDEX public.reports_one_unfinished;
CREATE UNIQUE INDEX reports_one_unfinished_year ON public.reports (org_id, started_by, year)
  WHERE status IN ('building', 'awaiting_confirmation', 'awaiting_approval') AND year IS NOT NULL;
CREATE UNIQUE INDEX reports_one_unfinished_period ON public.reports (org_id, started_by, period_start, period_end)
  WHERE status IN ('building', 'awaiting_confirmation', 'awaiting_approval') AND period_start IS NOT NULL;

COMMENT ON TABLE public.reports IS 'One sales report, for a calendar year or a run of months: who asked for it, how far it is, and the finished figures. Its report_id is also its Workflow run ID and its MCP task ID.';
