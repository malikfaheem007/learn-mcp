import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type Db } from "./db";
import { resumeAsService, serviceActor, TenantEnvelope, type TenantContext } from "./tenant";
import { inSpan } from "./observability";
import { logFailure } from "./tool-result";

// The audit log (step 16): one line for every tool call and every
// consequential MCP method, saying who did what, when, and how it ended.
// After an incident it answers "who removed Sara?" or "which client read the
// member list at 3 am?".
//
// What a line holds: the company, the user, the client app, the tool or
// method, the time, the result and how long it took. Never the arguments,
// the result's content, a token, a name or an email address: those can hold
// secrets or personal data, and the log must be safe to show an admin or an
// auditor. The user is an opaque ID; who it belongs to is looked up in the
// sign-in database only when needed.
//
// Where it goes: the audit_log table in the company's own database
// (db/migrations/0016_audit_log.sql), under the same row-level security as
// every company table, and append only: the connector may insert and read,
// never change or delete. The tool doesn't wait for that insert. It puts one
// small message on the AUDIT queue, and the consumer below saves a batch per
// company in one transaction. So a busy or briefly unreachable database never
// slows a tool down or fails it, and the line still arrives (the queue retries,
// then keeps it in a dead-letter queue). Each line also goes to the Worker's
// logs at once, so it can be seen in `cf observability` even before it is saved.

export const AUDIT_QUEUE = "learn-mcp-step-20-audit";

// How a call ended, from the server's side.
export const AUDIT_RESULTS = [
  "ok", // it did what was asked
  "error", // it refused or failed, with a message (not allowed, not found, Neon away...)
  "rate_limited", // refused by a rate limit, before it did anything
  "plan_limit", // refused because the company's plan had none left (step 20)
  "confirmation_needed", // a destructive tool waiting for the user (src/confirm.ts)
  "input_required", // the same, through an elicitation form
  "task_created", // a long job started as a task (src/report-tasks.ts)
] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];

// The MCP methods that aren't tools but still change something, so they
// are audited too. events/poll and tasks/get only read, and clients call them
// on a timer: they are rate-limited, but not audited, or their lines would
// bury everything else.
export const AUDITED_METHODS = ["events/subscribe", "events/unsubscribe", "tasks/update", "tasks/cancel"] as const;

// One line, as it travels on the queue. Checked again by the consumer: a
// message is only ever written if it has exactly this shape.
export const AuditMessage = z.strictObject({
  tenant: TenantEnvelope,
  // Made by the tool call, so a message delivered twice is saved once.
  id: z.uuid(),
  at: z.iso.datetime(),
  client: z.string().max(200),
  action: z.string().regex(/^[a-z_/]{1,64}$/),
  result: z.enum(AUDIT_RESULTS),
  ms: z.int().min(0).max(3_600_000),
});
export type AuditMessage = z.infer<typeof AuditMessage>;

// Records one call: to the logs now, and to the queue for the database. It
// never throws: an audit that can't be sent is logged as a failure, and the
// call's own answer still goes back to the user.
export async function recordAudit(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  // errorType goes to the Worker's logs only, not the audit table: it is
  // for whoever is fixing a fault, not for an auditor (src/call-guard.ts).
  entry: { client: string; action: string; result: AuditResult; ms: number; errorType?: string },
): Promise<void> {
  const message: AuditMessage = {
    tenant: { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId },
    id: crypto.randomUUID(),
    at: new Date().toISOString(),
    client: entry.client.slice(0, 200),
    action: entry.action,
    result: entry.result,
    ms: Math.min(Math.max(Math.round(entry.ms), 0), 3_600_000),
  };
  // The structured log line for every tool call (step 17): which tool, for
  // whom (opaque IDs), how long, how it ended and, if it failed, what kind of
  // failure. No arguments, no result text, no names or email addresses.
  console.log(
    JSON.stringify({
      event: "audit",
      org: ctx.orgId,
      user: ctx.userId,
      request: ctx.requestId,
      client: message.client,
      action: message.action,
      result: message.result,
      ms: message.ms,
      ...(entry.errorType ? { error_type: entry.errorType } : {}),
    }),
  );
  try {
    await inSpan("queue.send", { queue: "audit", org: ctx.orgId, messages: 1 }, () => env.AUDIT.send(message));
  } catch (error) {
    logFailure("audit send", error);
  }
}

// --------------------------------------------------------------- consumer

// Saves a batch of lines. It runs with no person behind it, as the
// "audit-writer" service: it gets each company's database from the tenants
// table, and only inserts into audit_log. Lines are grouped by company, so
// each company's lines are written in one transaction, in that company's own
// database, with that company set for row-level security.
export async function consumeAuditQueue(batch: MessageBatch<unknown>): Promise<void> {
  const byCompany = new Map<string, { message: Message<unknown>; line: AuditMessage }[]>();
  for (const message of batch.messages) {
    const parsed = AuditMessage.safeParse(message.body);
    if (!parsed.success) {
      // Not ours, or damaged: trying again won't help.
      console.log(JSON.stringify({ event: "audit.batch", outcome: "malformed" }));
      message.ack();
      continue;
    }
    const lines = byCompany.get(parsed.data.tenant.orgId) ?? [];
    lines.push({ message, line: parsed.data });
    byCompany.set(parsed.data.tenant.orgId, lines);
  }

  for (const [orgId, lines] of byCompany) {
    try {
      const service = await resumeAsService("audit-writer", lines[0]!.line.tenant);
      if (!service) throw new Error("audit envelope");
      await forTenant(service, (db) => saveAuditLines(db, orgId, lines.map((l) => l.line)), { write: true });
      for (const { message } of lines) message.ack();
      console.log(JSON.stringify({ event: "audit.batch", actor: serviceActor("audit-writer"), org: orgId, outcome: "saved", lines: lines.length }));
    } catch (error) {
      // Neon away: the queue tries these lines again later. Saving twice is
      // harmless (the line's id is unique).
      logFailure("audit save", error);
      for (const { message } of lines) message.retry();
    }
  }
}

// One INSERT for all of a company's lines in the batch. ON CONFLICT DO
// NOTHING makes a second delivery of the same line a no-op.
export async function saveAuditLines(db: Db, orgId: string, lines: AuditMessage[]): Promise<void> {
  const values: unknown[] = [];
  const rows = lines.map((l, i) => {
    values.push(orgId, l.id, l.at, l.tenant.userId, l.tenant.requestId, l.client, l.action, l.result, l.ms);
    const n = i * 9;
    return `($${n + 1}, $${n + 2}, $${n + 3}, $${n + 4}, $${n + 5}, $${n + 6}, $${n + 7}, $${n + 8}, $${n + 9})`;
  });
  await db.query(
    `INSERT INTO audit_log (org_id, id, at, user_id, request_id, client_id, action, result, duration_ms)
     VALUES ${rows.join(", ")}
     ON CONFLICT (org_id, id) DO NOTHING`,
    values,
  );
}
