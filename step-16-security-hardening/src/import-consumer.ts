import { env } from "cloudflare:workers";
import { forTenant } from "./db";
import { announceEvents } from "./event-outbox";
import { giveUpRows, ImportMessage, saveRows, stopImport, type BatchResult } from "./order-imports";
import { isAdmin, resumeCompany, resumeTenant } from "./tenant";
import { logFailure } from "./tool-result";

// The queue CONSUMER for bulk order imports (step 12). src/index.ts passes it
// every batch from the two queues in cloudflare.config.ts.
//
// A queue delivers each message AT LEAST once: now and then twice, and in any
// order. saveRows (src/order-imports.ts) is written so that a repeat changes
// nothing.
//
// Which errors are tried again? The question is always "could the same
// message succeed later?"
//
//   retry  The database or D1 can't be reached, a connection drops, a query
//          takes too long. Nothing was saved (the transaction rolled back),
//          and it may well work in 30 seconds. An error nobody foresaw is
//          retried too: if it keeps happening, the message ends up on the
//          dead-letter queue, where its rows are marked as failed.
//   ack    A bad row: it will be just as bad next time, so it is recorded
//          with a reason, and the message is done. The same for a user who
//          has lost the right to import (the import is marked refused), an
//          import that isn't theirs or was stopped, and a message that isn't
//          in our format: trying again can't change any of them.

export const IMPORT_QUEUE = "learn-mcp-step-16-order-imports";
export const IMPORT_DEAD_LETTER_QUEUE = "learn-mcp-step-16-order-imports-dlq";

export async function consumeImportQueues(batch: MessageBatch<unknown>): Promise<void> {
  const work = { [IMPORT_QUEUE]: importMessage, [IMPORT_DEAD_LETTER_QUEUE]: giveUpOnMessage }[batch.queue];
  if (!work) throw new Error(`No consumer for queue ${batch.queue}`);
  // Each message is acknowledged or retried on its own, so one that fails
  // doesn't send the others in its batch round again.
  for (const message of batch.messages) {
    try {
      await work(message.body);
      message.ack();
    } catch (error) {
      logFailure(`${batch.queue} (try ${message.attempts})`, error);
      // Waits retryDelay (cloudflare.config.ts). After maxRetries the message goes
      // to the dead-letter queue.
      message.retry();
    }
  }
}

// One message from the main queue: up to 50 rows of one import.
async function importMessage(body: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) return logOutcome("malformed");
  const { tenant, importId, rows } = parsed.data;

  // Whose work is this, and may they STILL do it? The import may have started
  // minutes ago, and its admin may have been removed or demoted since. So the
  // membership and role are read from the database now, before this message's
  // rows are saved, and never taken from the message.
  const ctx = await resumeTenant(env.DB, tenant);
  if (!ctx || !isAdmin(ctx)) {
    const reason = ctx
      ? "The person who started this import is no longer an admin of your company, so the rows not yet saved were not imported."
      : "The person who started this import is no longer a member of your company, so the rows not yet saved were not imported.";
    // Nobody's authority is needed to write this down: it is the server's own
    // record, and no order is saved.
    const company = await resumeCompany(tenant);
    if (company) await forTenant(company, (db) => stopImport(db, company.orgId, importId, tenant.userId, "refused", reason), { write: true });
    return logOutcome("refused", tenant, importId);
  }

  const result = await forTenant(ctx, (db) => saveRows(db, ctx.orgId, ctx.userId, importId, rows, ctx.requestId), { write: true });
  logOutcome(result.ignored ? "ignored" : "done", tenant, importId, result);
  // Committed: the saved orders' events are in the outbox. Tell the event
  // queue (never throws, so this message is still acknowledged).
  if (result.saved > 0) await announceEvents(tenant);
}

// One message from the dead-letter queue: it was tried, and failed, as often
// as it may. Its rows are marked as failed, so the import still finishes and
// says which rows are missing, instead of waiting for them forever. This runs
// for the server itself, not for a person: it saves no order, so there is no
// right to check again.
async function giveUpOnMessage(body: unknown): Promise<void> {
  const parsed = ImportMessage.safeParse(body);
  if (!parsed.success) return logOutcome("malformed");
  const { tenant, importId, rows } = parsed.data;
  const company = await resumeCompany(tenant);
  if (!company) return logOutcome("malformed");
  const result = await forTenant(company, (db) => giveUpRows(db, company.orgId, tenant.userId, importId, rows), { write: true });
  logOutcome(result.ignored ? "ignored" : "gave up", tenant, importId, result);
}

// One line per message: what became of it, for which company and import, and
// the request that started it. Counts only, never a row.
function logOutcome(outcome: string, tenant?: ImportMessage["tenant"], importId?: string, result?: BatchResult): void {
  const { saved, failed, skipped } = result ?? {};
  console.log(JSON.stringify({ event: "import.batch", outcome, org: tenant?.orgId, request: tenant?.requestId, import: importId, saved, failed, skipped }));
}
