-- 0011: each company's sales playbook (step 10, Skills over MCP).
--
-- One row per company: its monthly sales target, its product terms and the
-- sign-off steps for a monthly sales review. The server turns the row into
-- the company's own company-playbook skill (src/playbook.ts), listed and
-- served only to that company's users. A company without a row, or with an
-- empty one, has no playbook skill.
--
-- The values are plain data a company admin types in with
-- update_company_playbook. They are quoted into the skill as data, never as
-- instructions, so they are kept short and single-line: the tool checks each
-- item's length and characters, and these CHECKs are the backstop.
--
-- Protected like every company table: row-level security forced, one policy
-- on the company set for the transaction. The connector may read, insert and
-- update, but not delete or truncate: an admin clears a playbook by saving
-- empty values.

CREATE TABLE public.company_playbook (
  org_id         text PRIMARY KEY CHECK (org_id ~ '^[A-Za-z0-9_-]{1,100}$'),
  -- The monthly sales target, in the company's currency (company_settings).
  -- NULL: no target set.
  monthly_target numeric(14, 2) CHECK (monthly_target >= 0),
  -- The company's own words for its products and deals, at most 10.
  product_terms  text[] NOT NULL DEFAULT '{}'
                 CHECK (cardinality(product_terms) <= 10 AND char_length(array_to_string(product_terms, '')) <= 2000),
  -- What happens before a monthly review counts as done, in order, at most 5.
  signoff_steps  text[] NOT NULL DEFAULT '{}'
                 CHECK (cardinality(signoff_steps) <= 5 AND char_length(array_to_string(signoff_steps, '')) <= 600),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The admin who last changed it (a Better Auth user ID).
  updated_by     text NOT NULL CHECK (updated_by ~ '^[A-Za-z0-9_-]{1,100}$')
);

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
CREATE POLICY company_rows ON public.company_playbook FOR ALL
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO stockroom_connector;
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, stockroom_connector, CURRENT_USER;
