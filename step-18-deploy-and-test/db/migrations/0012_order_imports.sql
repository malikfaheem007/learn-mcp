-- 0012: bulk order imports (step 12, Cloudflare Queues).
--
-- Two tables, kept apart because they answer two questions:
--   imports      one row per import: who started it, how many rows it has, and
--                whether it was stopped.
--   import_rows  one row per CSV row that has been dealt with: the order it
--                became, or why it failed.
--
-- import_rows is what makes the queue consumer safe to repeat. A queue may
-- deliver a message twice, so the consumer writes a row's order and its
-- import_rows row in ONE transaction, and skips any row already here. The
-- primary key (company, import, row number) is the backstop: the same CSV row
-- can't be recorded twice, whatever the code does.
--
-- There is no "finished" column and no counter. An import is finished when it
-- has as many import_rows as total_rows; a counter updated by two consumers
-- at once could drift from the rows it counts.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction. The connector may not delete from
-- either table, and may not change an import_rows row once it is written.

CREATE TABLE public.imports (
  org_id      text NOT NULL CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  import_id   uuid NOT NULL,
  -- The admin whose authority the import runs under (a Better Auth user ID).
  -- The consumer checks their membership and role again before every write.
  started_by  text NOT NULL CHECK (started_by ~ '^[A-Za-z0-9_-]{1,100}$'),
  --   running  rows are on the queue, being worked on, or all dealt with
  --   refused  stopped: the admin lost the right to import
  --   failed   stopped: the rows couldn't be put on the queue
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'refused', 'failed')),
  -- Why it was stopped, in the server's own words. Empty while running.
  reason      text CHECK (char_length(reason) BETWEEN 1 AND 300),
  -- A fingerprint (SHA-256) of the file's rows, so the same file sent twice
  -- is recognised instead of imported twice. The file itself isn't kept.
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  total_rows  integer NOT NULL CHECK (total_rows > 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  -- When it was last started, resumed or stopped.
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'running') = (reason IS NULL))
);

CREATE TABLE public.import_rows (
  org_id     text NOT NULL,
  import_id  uuid NOT NULL,
  -- The row's number as a spreadsheet shows it: the header is row 1.
  row_number integer NOT NULL CHECK (row_number > 1),
  outcome    text NOT NULL CHECK (outcome IN ('saved', 'failed')),
  -- The order a saved row became. Set to null if that order is deleted later;
  -- the row still counts as saved, so the import can't create it again.
  order_id   bigint,
  -- Why a failed row failed, in the server's own words, never the file's text.
  reason     text CHECK (char_length(reason) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE SET NULL (order_id),
  CHECK ((outcome = 'failed') = (reason IS NOT NULL)),
  CHECK (outcome = 'saved' OR order_id IS NULL)
);

-- "My latest import", and "has this file been sent before?".
CREATE INDEX imports_by_user ON public.imports (org_id, started_by, created_at DESC);
CREATE INDEX imports_by_file ON public.imports (org_id, file_sha256);
-- Postgres doesn't index foreign keys itself; deleting an order looks here.
CREATE INDEX import_rows_by_order ON public.import_rows (org_id, order_id);

COMMENT ON TABLE public.imports     IS 'One bulk import of orders from a CSV file: who started it and how many rows it has.';
COMMENT ON TABLE public.import_rows IS 'What became of each row of an import: the order it was saved as, or why it failed.';

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.imports FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.import_rows FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.imports     TO stockroom_connector;
GRANT SELECT, INSERT         ON public.import_rows TO stockroom_connector;
REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, stockroom_connector, CURRENT_USER;
