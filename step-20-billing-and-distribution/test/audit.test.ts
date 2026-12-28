import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_QUEUE, AuditMessage, type AuditResult } from "../src/audit";
import { resultOf } from "../src/call-guard";
import { forTenant } from "../src/db";
import worker from "../src/index";
import { READ_LIMITS, userStateOf } from "../src/user-state";
import { callTool, newIdentity, rpcAs, type Identity } from "./helpers";
import { placeCompany } from "./owner-db";

// The audit log (step 16, src/audit.ts and src/call-guard.ts): one line per
// tool call and per state-changing MCP method, with who, what, when and how
// it ended, and nothing else.

// What each call put on the AUDIT queue. The real queue is stubbed so the
// tests read the messages themselves; the consumer is tested on its own below.
let sent: unknown[] = [];
beforeEach(() => {
  sent = [];
  vi.spyOn(env.AUDIT, "send").mockImplementation((async (body: unknown) => {
    sent.push(body);
  }) as unknown as typeof env.AUDIT.send);
});
afterEach(() => vi.restoreAllMocks());

const linesFor = (who: Identity) => sent.map((m) => AuditMessage.parse(m)).filter((m) => m.tenant.userId === who.userId);

describe("every tool call leaves exactly one line", () => {
  it("with the company, user, request, tool, time, result and duration, and nothing else", async () => {
    const me = newIdentity("member");
    await callTool(me, "view_draft");
    const [line, ...more] = linesFor(me);
    expect(more).toEqual([]);
    // AuditMessage is a strict object: a field such as the arguments or the
    // result's text would make it fail to parse.
    expect(line).toEqual({
      tenant: { orgId: me.orgId, userId: me.userId, requestId: me.requestId },
      id: expect.any(String),
      at: expect.any(String),
      client: "test",
      action: "view_draft",
      result: "ok",
      ms: expect.any(Number),
    });
    expect(Date.now() - Date.parse(line!.at)).toBeLessThan(60_000);
  });

  it("never carries the arguments or what the tool answered", async () => {
    const me = newIdentity("admin");
    const secretish = `secret-note-${crypto.randomUUID()}`;
    await callTool(me, "invite_member", { email: `${secretish}@example.com`, role: "member" });
    await callTool(me, "find_products", { description: secretish });
    expect(linesFor(me).map((l) => l.action)).toEqual(["invite_member", "find_products"]);
    expect(JSON.stringify(sent)).not.toContain(secretish);
    expect(JSON.stringify(sent)).not.toContain("example.com");
  });

  it.each<[string, AuditResult, (me: Identity) => Promise<unknown>]>([
    ["a refusal", "error", (me) => callTool(me, "list_company_members")],
    ["a destructive tool waiting for its confirmation token", "confirmation_needed", async (me) => {
      await userStateOf(me).setDraft({ customer_id: 5 });
      return callTool(me, "clear_draft");
    }],
    ["a destructive tool showing its form", "input_required", async (me) => {
      await userStateOf(me).setDraft({ customer_id: 5 });
      return rpcAs(me, "tools/call", { name: "clear_draft", arguments: {} }, { elicitation: "form" });
    }],
    ["a read past the read limit", "rate_limited", async (me) => {
      const stub = userStateOf(me);
      for (let i = 0; i < READ_LIMITS.read; i++) await stub.takeReadSlot("read");
      return callTool(me, "view_draft");
    }],
  ])("records %s as %s", async (_, expected, call) => {
    const me = newIdentity("member");
    await call(me);
    expect(linesFor(me).map((l) => l.result)).toEqual([expected]);
  });

  it("records the methods that change something, and not the polls", async () => {
    const me = newIdentity("member");
    await rpcAs(me, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: "https://hooks.example.com/x" } }, { events: true });
    await rpcAs(me, "events/poll", { name: "order.created", cursor: null }, { events: true });
    await rpcAs(me, "tasks/cancel", { taskId: "no-such-task" });
    expect(linesFor(me).map((l) => l.action)).toEqual(["events/unsubscribe", "tasks/cancel"]);
  });
});

describe("resultOf reads only the shape of a result", () => {
  it.each<[unknown, AuditResult]>([
    [{ content: [{ type: "text", text: "Done." }] }, "ok"],
    [{ isError: true, content: [{ type: "text", text: "Not allowed (403)" }] }, "error"],
    [{ isError: true, content: [{ type: "text", text: "Rate limit reached: ..." }] }, "rate_limited"],
    [{ isError: true, content: [{ type: "text", text: "Plan limit reached (402): ..." }] }, "plan_limit"],
    [{ content: [], structuredContent: { status: "confirmation_needed" } }, "confirmation_needed"],
    [{ content: [], structuredContent: { cleared: false, confirmation: { token: "t", expires_at: "x" } } }, "confirmation_needed"],
    [{ resultType: "input_required" }, "input_required"],
    [{ resultType: "task", taskId: "t" }, "task_created"],
    // A tool that says "Rate limit reached" later in its text is not refused.
    [{ isError: true, content: [{ type: "text", text: "Customer 'Rate limit reached' not found" }] }, "error"],
  ])("%j is %s", (result, expected) => {
    expect(resultOf(result)).toBe(expected);
  });
});

// ------------------------------------------------------------- the consumer

// Hands a batch to the Worker, as Cloudflare does.
async function deliver(bodies: unknown[]) {
  const batch = createMessageBatch(AUDIT_QUEUE, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
  const ctx = createExecutionContext();
  await worker.queue(batch);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks, retried: result.retryMessages.map((m) => m.msgId) };
}

const lineOf = (who: Identity, action = "list_orders", result: AuditResult = "ok"): AuditMessage => ({
  tenant: { orgId: who.orgId, userId: who.userId, requestId: who.requestId },
  id: crypto.randomUUID(),
  at: new Date().toISOString(),
  client: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  action,
  result,
  ms: 42,
});

// The company's saved lines, read as the connector does, under row-level
// security, from one database.
const savedLines = (who: Identity, database = "HYPERDRIVE") =>
  forTenant({ orgId: who.orgId, database }, async (db) =>
    (await db.query<{ id: string; user_id: string; action: string; result: string }>(
      "SELECT id::text AS id, user_id, action, result FROM audit_log WHERE org_id = $1 ORDER BY at",
      [who.orgId],
    )).rows,
  );

describe("the audit-writer service saves each line once, in the company's own database", () => {
  it("saves a batch with lines for two companies, each under its own company", async () => {
    const a = newIdentity("member");
    const b = newIdentity("admin");
    const lines = [lineOf(a), lineOf(b, "remove_member", "confirmation_needed"), lineOf(a, "create_order")];
    const { acked } = await deliver(lines);
    expect(acked.sort()).toEqual(["m0", "m1", "m2"]);
    // Both of a's lines can carry the same millisecond, and ORDER BY at gives
    // no fixed order for a tie, so compare them sorted.
    expect((await savedLines(a)).map((r) => r.action).sort()).toEqual(["create_order", "list_orders"]);
    expect(await savedLines(b)).toEqual([{ id: lines[1]!.id, user_id: b.userId, action: "remove_member", result: "confirmation_needed" }]);
  });

  it("saves a line delivered twice only once", async () => {
    const me = newIdentity("member");
    const line = lineOf(me);
    await deliver([line]);
    await deliver([line, line]);
    expect(await savedLines(me)).toHaveLength(1);
  });

  it("puts a dedicated company's lines in its own database", async () => {
    const me = newIdentity("admin");
    await placeCompany(me.orgId, "HYPERDRIVE_RETAIL");
    await deliver([lineOf(me)]);
    expect(await savedLines(me)).toEqual([]);
    expect(await savedLines(me, "HYPERDRIVE_RETAIL")).toHaveLength(1);
  });

  it("acknowledges and drops a message that isn't an audit line, without saving anything", async () => {
    const me = newIdentity("member");
    const withArguments = { ...lineOf(me), arguments: { email: "x@example.com" } };
    const { acked, retried } = await deliver([{ hello: "world" }, withArguments, { ...lineOf(me), action: "DROP TABLE" }]);
    expect(acked.sort()).toEqual(["m0", "m1", "m2"]);
    expect(retried).toEqual([]);
    expect(await savedLines(me)).toEqual([]);
  });
});

describe("the read limits, per user", () => {
  // Moves every recorded read `ms` into the past.
  const timePasses = (who: Identity, ms: number) =>
    runInDurableObject(userStateOf(who), (_i, state) => void state.storage.sql.exec("UPDATE read_calls SET at = at - ?", ms));

  it("refuses the 61st read in a minute with when to try again, and lets it through a minute later", async () => {
    const me = newIdentity("member");
    for (let i = 0; i < READ_LIMITS.read; i++) expect((await userStateOf(me).takeReadSlot("read")).allowed).toBe(true);
    const refused = await callTool(me, "view_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toMatch(/^Rate limit reached: you have made 60 reads in the last minute.*Wait \d+ seconds?/);
    await timePasses(me, 60_001);
    expect((await callTool(me, "view_draft")).isError).toBeFalsy();
  });

  it("counts searches, reads and polls on their own", async () => {
    const me = newIdentity("member");
    const stub = userStateOf(me);
    for (let i = 0; i < READ_LIMITS.search; i++) await stub.takeReadSlot("search");
    // Out of searches: find_products is refused before it calls Workers AI...
    expect((await callTool(me, "find_products", { description: "mango juice" })).content[0]?.text).toMatch(/^Rate limit reached: you have made 20 searches/);
    // ...while other reads, and polls, still work.
    expect((await callTool(me, "view_draft")).isError).toBeFalsy();
    expect((await rpcAs(me, "events/poll", { name: "order.created", cursor: null }, { events: true })).error).toBeUndefined();
  });

  it("refuses the 61st poll with a rate-limit error, for events and tasks alike", async () => {
    const me = newIdentity("member");
    const stub = userStateOf(me);
    for (let i = 0; i < READ_LIMITS.poll; i++) await stub.takeReadSlot("poll");
    const events = await rpcAs(me, "events/poll", { name: "order.created", cursor: null }, { events: true });
    expect(events.error?.message).toMatch(/^Rate limit reached: you have made 60 polls/);
    const task = await rpcAs(me, "tasks/get", { taskId: "anything" });
    expect(task.error?.message).toMatch(/^Rate limit reached/);
  });

  it("counts each user on their own, also within one company", async () => {
    const busy = newIdentity("member");
    const colleague = newIdentity("member", busy.orgId);
    for (let i = 0; i < READ_LIMITS.read; i++) await userStateOf(busy).takeReadSlot("read");
    expect((await callTool(busy, "view_draft")).isError).toBe(true);
    expect((await callTool(colleague, "view_draft")).isError).toBeFalsy();
  });
});
