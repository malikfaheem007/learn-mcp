-- 0018: a new way for a tool call to end, in the audit log (step 20).
--
-- "plan_limit": the company's plan had none of that work left this month,
-- so the call was refused before it did anything (src/call-guard.ts). The
-- audit log's CHECK lists every result, so it gets the new one here. 0016
-- is never edited: it has already run on every database.

ALTER TABLE public.audit_log DROP CONSTRAINT audit_log_result_check;
ALTER TABLE public.audit_log ADD CONSTRAINT audit_log_result_check
  CHECK (result IN ('ok', 'error', 'rate_limited', 'plan_limit', 'confirmation_needed', 'input_required', 'task_created'));
