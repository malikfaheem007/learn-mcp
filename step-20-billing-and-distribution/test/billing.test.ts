import { createExecutionContext, createMessageBatch, getQueueResult, introspectWorkflowInstance } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { companyUsageOf } from "../src/company-usage";
import type { CsvRow } from "../src/csv";
import { forTenant } from "../src/db";
import { IMPORT_QUEUE } from "../src/import-consumer";
import worker from "../src/index";
import { beginImport, messagesFor } from "../src/order-imports";
import { PLANS } from "../src/plans";
import { ReportParams } from "../src/report-workflow";
import { beginReport, yearPeriod } from "../src/sales-report";
import { envelopeOf } from "../src/tenant";
import { callTool, signedUp, textOf, type Identity, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";
import { seedOrders } from "./report-seed";

// Step 20, prompt 5: the billing can't be tricked. Each test drives the server
// the way the real thing does: tools through /mcp, Stripe's events through
// POST /stripe/webhook signed with the test webhook secret, queue batches
// through the Worker's queue() handler, and report runs through Cloudflare's
// local Workflows engine. Nothing calls Stripe: BILLING_API is "test", so
// upgrade_plan makes a fake cs_test_ session.
//
// The tests' default plan is Team (vitest.config.ts, DEFAULT_PLAN), so a
// company that never paid can run every report.

// Report runs and many MCP clients at once take a while.
vi.setConfig({ testTimeout: 90_000 });

let logs: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logs = vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------- helpers

const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const stripeId = (prefix: "evt" | "sub" | "cus") => `${prefix}_${hex(crypto.getRandomValues(new Uint8Array(12)))}`;

// Sends an event to the webhook the way Stripe does: the raw body, signed
// with HMAC-SHA256 over "t.body" and sent in the Stripe-Signature header.
async function deliver(event: Record<string, unknown>): Promise<{ status: number; outcome?: string }> {
  const body = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(env.STRIPE_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
  const response = await exports.default.fetch(
    new Request("http://localhost/stripe/webhook", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json", "Stripe-Signature": `t=${t},v1=${signature}` },
      body,
    }),
  );
  const json = (await response.json()) as { outcome?: string };
  return { status: response.status, outcome: json.outcome };
}

// Stripe's events, with only the fields the webhook reads, plus metadata
// that tries to name another company: the webhook must never read it.
type Paid = { session: string; subscription: string; customer: string };
const completed = (paid: Paid, created: number, metadata: Record<string, string> = {}) => ({
  id: stripeId("evt"),
  type: "checkout.session.completed",
  created,
  livemode: false,
  data: {
    object: {
      id: paid.session,
      object: "checkout.session",
      status: "complete",
      payment_status: "paid",
      customer: paid.customer,
      subscription: paid.subscription,
      client_reference_id: metadata.org_id ?? null,
      metadata,
    },
  },
});
const subscriptionEvent = (
  type: "customer.subscription.updated" | "customer.subscription.deleted",
  paid: Paid,
  created: number,
  { status = "active", plan = "pro" as "pro" | "team", metadata = {} as Record<string, string> } = {},
) => ({
  id: stripeId("evt"),
  type,
  created,
  livemode: false,
  data: {
    object: {
      id: paid.subscription,
      object: "subscription",
      status: type === "customer.subscription.deleted" ? "canceled" : status,
      customer: paid.customer,
      items: { data: [{ price: { lookup_key: PLANS[plan].lookupKey }, current_period_end: created + 30 * 86_400 }] },
      metadata,
    },
  },
});

// An admin asks to upgrade, as in the chat. This test client can't open
// URLs, so the link comes back as text; the session ID is its last part.
async function checkout(admin: Identity, plan: "pro" | "team" = "pro"): Promise<Paid> {
  const result = await callTool(admin, "upgrade_plan", { plan });
  expect(result.structuredContent?.status, textOf(result)).toBe("checkout_created");
  const session = String(result.structuredContent?.checkout_url).split("/").pop()!;
  expect(session).toMatch(/^cs_test_/);
  return { session, subscription: stripeId("sub"), customer: stripeId("cus") };
}

// An admin whose company has paid for `plan`: Checkout, then Stripe's event.
async function paying(plan: "pro" | "team" = "pro", created = Math.floor(Date.now() / 1000) - 3600): Promise<{ admin: Identity; paid: Paid }> {
  const admin = await signedUp("admin");
  const paid = await checkout(admin, plan);
  expect((await deliver(completed(paid, created))).outcome).toBe("applied");
  return { admin, paid };
}

const planOf = async (who: Identity) => {
  const result = await callTool(who, "get_my_plan");
  expect(result.isError, textOf(result)).toBeFalsy();
  return { plan: result.structuredContent?.plan, status: result.structuredContent?.status };
};

// Read as the owner, inside the company, through row-level security.
const ownerRead = <T>(orgId: string, sql: string, params: unknown[] = []) =>
  withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await db.query(sql, params);
    await db.query("COMMIT");
    return rows as T[];
  });

// ------------------------------------------------------------------ the tests

describe("1. only an owner or admin can upgrade", () => {
  it("refuses a member, and no Checkout session is made or recorded", async () => {
    const admin = await signedUp("admin");
    const member = await signedUp("member", admin.orgId);
    const refused = await callTool(member, "upgrade_plan", { plan: "pro" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/Not allowed \(403\)/);
    expect(refused.structuredContent?.checkout_url).toBeUndefined();
    expect(await ownerRead(admin.orgId, "SELECT session_id FROM billing_checkout_sessions WHERE org_id = $1", [admin.orgId])).toEqual([]);

    // The same company's admin may, and the session is recorded against it.
    const paid = await checkout(admin);
    expect(await ownerRead(admin.orgId, "SELECT session_id, created_by FROM billing_checkout_sessions WHERE org_id = $1", [admin.orgId])).toEqual([
      { session_id: paid.session, created_by: admin.userId },
    ]);
  });
});

describe("2. a webhook for company A's session can't change company B's plan", () => {
  it("applies A's Checkout to A only, even when its metadata names B", async () => {
    const a = await signedUp("admin");
    const b = await signedUp("admin");
    const bBefore = await planOf(b);
    const paid = await checkout(a);
    const naming = { org_id: b.orgId, orgId: b.orgId, company: b.orgId };

    expect(await deliver(completed(paid, Math.floor(Date.now() / 1000) - 60, naming))).toEqual({ status: 200, outcome: "applied" });
    expect(await planOf(a)).toEqual({ plan: "pro", status: "active" });
    expect(await planOf(b)).toEqual(bBefore);
    expect(await ownerRead(b.orgId, "SELECT event_id FROM billing_events WHERE org_id = $1", [b.orgId])).toEqual([]);

    // A later event about A's subscription that names B changes A, never B.
    const update = subscriptionEvent("customer.subscription.updated", paid, Math.floor(Date.now() / 1000), { plan: "team", metadata: naming });
    expect(await deliver(update)).toEqual({ status: 200, outcome: "applied" });
    expect((await planOf(a)).plan).toBe("team");
    expect(await planOf(b)).toEqual(bBefore);
  });

  it("finds no company for a session this server never made, whatever it names", async () => {
    const b = await signedUp("admin");
    const bBefore = await planOf(b);
    const forged: Paid = { session: `cs_test_${hex(crypto.getRandomValues(new Uint8Array(16)))}`, subscription: stripeId("sub"), customer: stripeId("cus") };
    expect(await deliver(completed(forged, Math.floor(Date.now() / 1000), { org_id: b.orgId }))).toEqual({ status: 200, outcome: "unknown_session" });
    expect(await planOf(b)).toEqual(bBefore);
  });
});

describe("3. the same event delivered twice changes the plan once", () => {
  it("applies the first copy and records the second as a duplicate", async () => {
    const admin = await signedUp("admin");
    const paid = await checkout(admin);
    const event = completed(paid, Math.floor(Date.now() / 1000) - 60);
    expect((await deliver(event)).outcome).toBe("applied");
    expect((await deliver(event)).outcome).toBe("duplicate");
    expect(await ownerRead(admin.orgId, "SELECT outcome FROM billing_events WHERE event_id = $1", [event.id])).toEqual([{ outcome: "applied" }]);

    // A repeat of the cancellation can't cancel a plan paid for again since:
    // the company cancels, a new subscription moves it to Team, and the
    // cancellation arrives a second time.
    const now = Math.floor(Date.now() / 1000);
    const cancelled = subscriptionEvent("customer.subscription.deleted", paid, now - 30);
    expect((await deliver(cancelled)).outcome).toBe("applied");
    expect((await planOf(admin)).plan).toBe("free");
    expect((await deliver(subscriptionEvent("customer.subscription.updated", paid, now, { plan: "team" }))).outcome).toBe("applied");
    expect((await deliver(cancelled)).outcome).toBe("duplicate");
    expect(await planOf(admin)).toEqual({ plan: "team", status: "active" });
  });

  it("applies one of two copies sent at the same moment", async () => {
    const admin = await signedUp("admin");
    const paid = await checkout(admin);
    const event = completed(paid, Math.floor(Date.now() / 1000) - 60);
    const outcomes = (await Promise.all([deliver(event), deliver(event)])).map((r) => r.outcome).sort();
    expect(outcomes).toEqual(["applied", "duplicate"]);
    expect(await ownerRead(admin.orgId, "SELECT event_id FROM billing_events WHERE event_id = $1", [event.id])).toHaveLength(1);
  });
});

describe("4. an older event arriving after a newer one doesn't undo it", () => {
  it("keeps Team when a cancellation created before the move to Team arrives last", async () => {
    const t = Math.floor(Date.now() / 1000) - 600;
    const { admin, paid } = await paying("pro", t);
    expect((await deliver(subscriptionEvent("customer.subscription.updated", paid, t + 200, { plan: "team" }))).outcome).toBe("applied");
    const late = subscriptionEvent("customer.subscription.deleted", paid, t + 100);
    expect(await deliver(late)).toEqual({ status: 200, outcome: "stale" });
    expect(await planOf(admin)).toEqual({ plan: "team", status: "active" });
    // The company's usage object keeps the newer plan too.
    expect((await companyUsageOf(admin).snapshot()).plan).toBe("team");
  });
});

describe("5. twenty tool calls at once can't go past the usage limit", () => {
  it("lets exactly the calls that fit through, and refuses the rest with the plan-limit message", async () => {
    const member = await signedUp("member");
    const usage = companyUsageOf(member);
    // Free (500 calls a month) with 495 already used: room for 5.
    await usage.setPlan("free", 0);
    expect((await usage.spend("calls", 495)).status).toBe("ok");

    const results: ToolResult[] = await Promise.all(Array.from({ length: 20 }, () => callTool(member, "list_my_companies")));
    const refused = results.filter((r) => r.isError && textOf(r).startsWith("Plan limit reached (402)"));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    expect(refused).toHaveLength(15);
    expect(textOf(refused[0]!)).toContain("/plans");
    expect((await usage.snapshot()).used.calls).toBe(500);

    // get_my_plan still works at the limit, and isn't counted. (It shows
    // Neon's plan, the record: Team, the tests' default. The Free above was
    // only the usage object's copy, set by hand for this test.)
    await planOf(member);
    expect((await usage.snapshot()).used.calls).toBe(500);
    // Each refusal has its audit line as plan_limit (the line the audit
    // queue writes to audit_log a moment later, src/audit.ts).
    const audited = logs.mock.calls
      .map(([line]: unknown[]) => (typeof line === "string" && line.startsWith("{") ? (JSON.parse(line) as Record<string, unknown>) : {}))
      .filter((l: Record<string, unknown>) => l.event === "audit" && l.org === member.orgId && l.result === "plan_limit");
    expect(audited).toHaveLength(15);
  });
});

describe("6. a cancellation stops queued work at its next run-time check", () => {
  it("stops a report that was waiting to run, before it reads any order", async () => {
    const { admin, paid } = await paying("pro");
    await seedOrders(admin.orgId, 7);
    const period = yearPeriod(2025);
    const { reportId } = await forTenant(admin, (db) => beginReport(db, admin.orgId, admin.userId, period), { write: true });
    // As start_sales_report starts it: on the plan it was counted against.
    const params: ReportParams = { tenant: envelopeOf(admin), reportId, ...period, plan: "pro" };

    // The subscription is cancelled while the report is still queued.
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", paid, Math.floor(Date.now() / 1000))))).toEqual({ status: 200, outcome: "applied" });

    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => m.disableRetryDelays());
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ report_id: reportId, status: "cancelled" });

    const [row] = await ownerRead<{ status: string; reason: string; pages_done: number; summary: unknown }>(
      admin.orgId,
      "SELECT status, reason, pages_done, summary FROM reports WHERE org_id = $1 AND report_id = $2",
      [admin.orgId, reportId],
    );
    expect(row).toMatchObject({ status: "cancelled", pages_done: 0, summary: null });
    expect(row!.reason).toContain("plan changed to Free");
  });

  it("stops an import between two messages: what was saved stays, the rest isn't imported", async () => {
    const { admin, paid } = await paying("pro");
    // A catalog: "Product 1" and the customer c1@example.com.
    await seedOrders(admin.orgId, 1);
    const rows: CsvRow[] = Array.from({ length: 120 }, (_, i) => ({ row: i + 2, cells: ["2025-03-01", "c1@example.com", "Product 1", "1", "10.00"] }));
    const sha = hex(crypto.getRandomValues(new Uint8Array(32)));
    const begun = await forTenant(admin, (db) => beginImport(db, admin.orgId, admin.userId, sha, rows.length), { write: true });
    if (!("importId" in begun)) throw new Error("not started");
    // As bulk_import_orders queues it: on the plan it was counted against.
    const messages = messagesFor(envelopeOf(admin), begun.importId, rows, "pro");
    expect(messages).toHaveLength(3);

    const queue = async (...bodies: unknown[]) => {
      const batch = createMessageBatch(IMPORT_QUEUE, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
      const ctx = createExecutionContext();
      await worker.queue(batch);
      const result = await getQueueResult(batch, ctx);
      return { acked: result.explicitAcks, retried: result.retryMessages.map((m) => m.msgId) };
    };

    await queue(messages[0]);
    expect((await deliver(subscriptionEvent("customer.subscription.deleted", paid, Math.floor(Date.now() / 1000)))).outcome).toBe("applied");
    // Acknowledged, not retried: no number of tries brings the plan back.
    expect(await queue(messages[1], messages[2])).toEqual({ acked: ["m0", "m1"], retried: [] });

    const imported = await ownerRead<{ n: string }>(admin.orgId, "SELECT count(*) AS n FROM import_rows WHERE org_id = $1 AND import_id = $2", [
      admin.orgId,
      begun.importId,
    ]);
    expect(Number(imported[0]!.n)).toBe(50);
    const [record] = await ownerRead<{ status: string; reason: string }>(admin.orgId, "SELECT status, reason FROM imports WHERE org_id = $1 AND import_id = $2", [
      admin.orgId,
      begun.importId,
    ]);
    expect(record).toMatchObject({ status: "refused" });
    expect(record!.reason).toContain("plan changed to Free");
  });
});

describe("7. a report that stops before it is built gives its report-months back", () => {
  it("refunds a report for a period with no orders, and only once", async () => {
    // Found in prompt 7: a 2024 report with no orders failed, and its 12
    // report-months stayed counted.
    const admin = await signedUp("admin");
    await planOf(admin); // reads the plan into the usage object
    const usage = companyUsageOf(admin);
    expect(await usage.spend("report_months", 12)).toMatchObject({ status: "ok" });
    const month = (await usage.snapshot()).month;

    const period = yearPeriod(2024); // this company has no orders at all
    const { reportId } = await forTenant(admin, (db) => beginReport(db, admin.orgId, admin.userId, period), { write: true });
    const params: ReportParams = { tenant: envelopeOf(admin), reportId, ...period, charge: { units: 12, month } };

    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => m.disableRetryDelays());
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toEqual({ report_id: reportId, status: "failed" });
    expect((await usage.snapshot()).used.report_months).toBe(0);

    // The step may run again: the same report is never refunded twice.
    await usage.spend("report_months", 5);
    expect(await usage.refundOnce(reportId, "report_months", 12, month)).toBe(false);
    expect((await usage.snapshot()).used.report_months).toBe(5);
  });
});
