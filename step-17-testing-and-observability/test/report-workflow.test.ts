import { introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { APPROVAL_EVENT, CONFIRM_EVENT, CONFIRM_ROUNDS, REPORT_REASONS, ReportParams } from "../src/report-workflow";
import {
  addUp,
  beginReport,
  calendarYear,
  lastDay,
  MAX_ORDERS,
  monthCount,
  monthsOf,
  PAGE_SIZE,
  periodScope,
  readPage,
  recordProgress,
  saveReport,
  stopReport,
  yearPeriod,
  type PageTotals,
  type ReportSummary,
} from "../src/sales-report";
import { salesSummary } from "../src/sales-summary";
import { envelopeOf } from "../src/tenant";
import configText from "../cloudflare.config.ts?raw";
import { signedUp, type Identity } from "./helpers";
import { placeCompany, withOwner } from "./owner-db";
import { seedOrders } from "./report-seed";

// The sales report Workflow (src/report-workflow.ts), run for real by
// Cloudflare's local Workflows engine. The introspector only removes the waits
// between tries and makes chosen steps fail; the steps themselves run as
// deployed, against this run's Neon branch.

const RETAIL = "HYPERDRIVE_RETAIL";
const DEDICATED = env.TEST_DEDICATED_OWNER_DATABASE_URL;
const YEAR = 2025;
const PERIOD = yearPeriod(YEAR);

// A run opens many connections to a distant database, one or two per step.
vi.setConfig({ testTimeout: 90_000 });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------- helpers

async function member(orders = 7): Promise<Identity> {
  const who = await signedUp("member");
  if (orders > 0) await seedOrders(who.orgId, orders);
  return who;
}

// Records a report as the start tool will, and returns the run's parameters.
async function begin(who: Identity): Promise<ReportParams> {
  const { reportId } = await forTenant(who, (db) => beginReport(db, who.orgId, who.userId, PERIOD), { write: true });
  return { tenant: envelopeOf(who), reportId, ...PERIOD };
}

type ReportRow = { status: string; reason: string | null; pages_done: number; pages_total: number | null; summary: ReportSummary | null; updated_at: Date };
const reportOf = (who: Identity, reportId: string) =>
  forTenant(who, async (db) =>
    (await db.query<ReportRow>("SELECT status, reason, pages_done, pages_total, summary, updated_at FROM reports WHERE org_id = $1 AND report_id = $2", [who.orgId, reportId])).rows[0],
  );

type Introspector = Awaited<ReturnType<typeof introspectWorkflowInstance>>;
type Modifier = Parameters<Parameters<Introspector["modify"]>[0]>[0];

// Starts a run and waits until it ends, or until it waits for approval.
async function run(params: unknown, end: "complete" | "errored" | "waiting" = "complete", modify: (m: Modifier) => Promise<void> = async () => undefined, id = crypto.randomUUID() as string) {
  await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, id);
  await instance.modify(async (m) => {
    await m.disableRetryDelays();
    await modify(m);
  });
  await env.SALES_REPORTS.create({ id, params });
  // The local engine doesn't report "waiting" for a run waiting on an event, so
  // wait for the step just before the wait instead.
  if (end === "waiting") {
    await instance.waitForStepResult({ name: "save the report" });
    // Stopped here, so it doesn't sit waiting for a week after the test.
    // Stopping changes nothing in Neon: the report stays as the steps left
    // it, awaiting approval.
    await (await env.SALES_REPORTS.get(id)).terminate();
    await instance.waitForStatus("terminated");
    return {};
  }
  await instance.waitForStatus(end);
  return end === "complete" ? { output: await instance.getOutput() } : { error: await instance.getError() };
}

const removeFromCompany = (who: Identity) => env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(who.userId).run();
const scopeOf = (who: Identity) => forTenant(who, (db) => periodScope(db, who.orgId, PERIOD));

// ------------------------------------------------------------- the config

describe("the Workflow", () => {
  it("is declared under exports and bound as SALES_REPORTS, with the step number in its name", () => {
    expect(configText).toContain("const REPORT_WORKFLOW = `${WORKER}-sales-report`");
    expect(configText).toContain("SalesReportWorkflow: exports.workflow({ name: REPORT_WORKFLOW })");
    expect(configText).toContain('SALES_REPORTS: bindings.workflow({ name: REPORT_WORKFLOW, worker: WORKER, exportName: "SalesReportWorkflow" })');
  });
});

// ------------------------------------------------------------- the period

describe("a period of months", () => {
  it("counts months across a year end, and knows the last day of February", () => {
    expect(monthsOf({ from: "2024-11", to: "2025-02" })).toEqual(["2024-11", "2024-12", "2025-01", "2025-02"]);
    expect(monthCount({ from: "2024-01", to: "2025-12" })).toBe(24);
    expect(lastDay({ from: "2024-02", to: "2024-02" })).toBe("2024-02-29");
    expect(lastDay({ from: "2025-02", to: "2025-02" })).toBe("2025-02-28");
    expect(lastDay({ from: "2025-01", to: "2025-12" })).toBe("2025-12-31");
  });

  it("treats exactly one calendar year as that year, and nothing else", () => {
    expect(calendarYear(yearPeriod(2025))).toBe(2025);
    expect(calendarYear({ from: "2025-02", to: "2026-01" })).toBeNull();
    expect(calendarYear({ from: "2025-01", to: "2025-11" })).toBeNull();
  });
});

// ------------------------------------------------------------ the figures

describe("addUp", () => {
  const page = (over: Partial<PageTotals>): PageTotals => ({ orders: 0, lastOrderId: null, months: [], products: [], customers: [], ...over });

  it("adds whole cents, so nothing is lost to rounding", () => {
    const cent = page({ months: [{ month: "2025-03", orders: 1, units: 1, cents: 10 }], products: [{ id: "1", orders: 1, units: 1, cents: 10 }] });
    const report = addUp(PERIOD, [cent, cent, cent]);
    expect(report.totals).toMatchObject({ orders: 3, units: 3, revenue: "0.30", products: 1 });
    expect(report.top_products).toEqual([{ id: "1", orders: 3, units: 3, revenue: "0.30", share_percent: 100 }]);
  });

  it("lists all twelve months and only the top ten, with ties in a fixed order", () => {
    const products = Array.from({ length: 12 }, (_, i) => ({ id: String(12 - i), orders: 1, units: 1, cents: 500 }));
    const report = addUp(PERIOD, [page({ products })]);
    expect(report.by_month.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, "0")}`));
    expect(report.by_month[0]).toEqual({ month: "2025-01", orders: 0, units: 0, revenue: "0.00" });
    expect(report.top_products.map((p) => p.id)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  });
});

describe("a report over several pages", () => {
  const ORDERS = 2 * PAGE_SIZE + 300;
  let who: Identity;
  beforeAll(async () => {
    who = await member(ORDERS);
  }, 60_000);

  // get_sales_summary's own figures for the same year.
  const expected = async () => {
    const period = { from: "2025-01-01", to: "2025-12-31" };
    return forTenant(who, async (db) => ({
      month: await salesSummary(db, who.orgId, "month", period, 12),
      product: await salesSummary(db, who.orgId, "product", period, 10),
      customer: await salesSummary(db, who.orgId, "customer", period, 10),
    }));
  };

  it("has the same figures as get_sales_summary, and waits for approval", async () => {
    const params = await begin(who);
    await run(params, "waiting");
    const report = await reportOf(who, params.reportId);
    expect(report).toMatchObject({ status: "awaiting_approval", reason: null, pages_done: 3, pages_total: 3 });

    const { month, product, customer } = await expected();
    const summary = report!.summary!;
    expect(summary.totals).toEqual({ orders: ORDERS, units: month.totals.units, revenue: month.totals.revenue, products: 12, customers: 40 });
    expect(month.totals.orders).toBe(ORDERS);
    expect(summary.by_month.map((m) => [m.month, m.orders, m.units, Number(m.revenue)])).toEqual(
      month.rows.map((r) => [r.month, r.orders, r.units, Number(r.revenue)]),
    );
    expect(summary.top_products.map((p) => [p.product_id, p.product, p.orders, p.units, Number(p.revenue), p.share_percent])).toEqual(
      product.rows.map((r) => [r.product_id, r.product, r.orders, r.units, Number(r.revenue), Number(r.share_percent)]),
    );
    expect(summary.top_customers.map((c) => [c.customer_id, c.customer, c.orders, c.units, Number(c.revenue)])).toEqual(
      customer.rows.map((r) => [r.customer_id, r.customer, r.orders, r.units, Number(r.revenue)]),
    );
  });

  it("counts nothing twice when pages and the save fail and are tried again", async () => {
    const colleague = await signedUp("member", who.orgId);
    const params = await begin(colleague);
    await run(params, "waiting", async (m) => {
      await m.mockStepError({ name: "count the orders" }, new Error("lost connection"), 1);
      await m.mockStepError({ name: "read page 2" }, new Error("lost connection"), 2);
      await m.mockStepError({ name: "save the report" }, new Error("lost connection"), 1);
    });
    const { month } = await expected();
    const report = await reportOf(colleague, params.reportId);
    expect(report?.status).toBe("awaiting_approval");
    expect(report?.summary?.totals).toMatchObject({ orders: ORDERS, units: month.totals.units, revenue: month.totals.revenue });
  });

  it("leaves out an order saved while the report was being built, on every page", async () => {
    const colleague = await signedUp("member", who.orgId);
    const params = await begin(colleague);
    const scope = await scopeOf(colleague);
    // The run sees the period as it was before this order.
    await withOwner(async (db) => {
      await db.query("INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 600000, 'SO-600000', 1, '2025-06-01')", [who.orgId]);
      await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 600000, 1, 1, 1000000)", [who.orgId]);
    });
    try {
      await run(params, "waiting", (m) => m.mockStepResult({ name: "count the orders" }, { ok: true, value: scope }));
      expect((await reportOf(colleague, params.reportId))?.summary?.totals.orders).toBe(ORDERS);
    } finally {
      await withOwner((db) => db.query("DELETE FROM orders WHERE org_id = $1 AND order_id = 600000", [who.orgId]));
    }
  });
});

// --------------------------------------------------- doing a step twice

describe("a step that did its work and is then run again", () => {
  it("gives the same page, the same progress and the same saved report", async () => {
    const who = await member();
    const { reportId } = await begin(who);
    const write = <T>(work: Parameters<typeof forTenant<T>>[1]) => forTenant(who, work, { write: true });
    const scope = await scopeOf(who);
    const read = () => forTenant(who, (db) => readPage(db, who.orgId, PERIOD, "0", scope.lastOrderId));
    const page = await read();
    expect(page.orders).toBe(7);
    expect(await read()).toEqual(page);

    for (const pages of [2, 2, 1]) expect(await write((db) => recordProgress(db, who.orgId, who.userId, reportId, pages, 3))).toBe(true);
    expect(await reportOf(who, reportId)).toMatchObject({ pages_done: 2, pages_total: 3 });

    const save = (orders: PageTotals[]) => write((db) => saveReport(db, who.orgId, who.userId, reportId, addUp(PERIOD, orders)));
    expect(await save([page])).toBe(true);
    const saved = await reportOf(who, reportId);
    // The second try says "done" and leaves the row exactly as it was.
    expect(await save([])).toBe(true);
    expect(await reportOf(who, reportId)).toEqual(saved);
  });

  it("stops a report once: a later reason doesn't replace the first", async () => {
    const who = await member(0);
    const { reportId } = await begin(who);
    const stop = (reason: string) => forTenant(who, (db) => stopReport(db, who.orgId, reportId, "failed", reason), { write: true });
    expect([await stop("first"), await stop("second")]).toEqual([true, false]);
    expect((await reportOf(who, reportId))?.reason).toBe("first");
  });

  it("starts one unfinished report per person and year, and a new one once it ended", async () => {
    const who = await member(0);
    const start = () => forTenant(who, (db) => beginReport(db, who.orgId, who.userId, PERIOD), { write: true });
    const [one, two] = await Promise.all([start(), start()]);
    expect(one.reportId).toBe(two.reportId);
    expect([one.isNew, two.isNew].sort()).toEqual([false, true]);
    await forTenant(who, (db) => stopReport(db, who.orgId, one.reportId, "failed", "x"), { write: true });
    expect((await start()).isNew).toBe(true);
  });
});

// ------------------------------------------------- when it can't be built

describe("a report that can't be built", () => {
  it("is marked failed, and the run errored, once a step has used up its tries", async () => {
    const who = await member();
    const params = await begin(who);
    const { error } = await run(params, "errored", (m) => m.mockStepError({ name: "read page 1" }, new Error("lost connection")));
    expect(error).toBeDefined();
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "failed", reason: REPORT_REASONS.broken, summary: null });
  });

  it("passes on no database error text, only which step it was", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const who = await member(0);
    const params = await begin(who);
    // The company's database can't be found, so every step really fails.
    await placeCompany(who.orgId, "HYPERDRIVE_MISSING");
    const { error } = await run(params, "errored");
    expect(error?.message).toContain("couldn't reach the company's data");
    expect(error?.message).not.toContain("HYPERDRIVE");
  });

  it("says so when the period has no orders, without trying again", async () => {
    const who = await member(0);
    const params = await begin(who);
    expect(await run(params)).toEqual({ output: { report_id: params.reportId, status: "failed" } });
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "failed", reason: REPORT_REASONS.noOrders });
  });

  it("refuses a period with too many orders instead of leaving some out", async () => {
    const who = await member(MAX_ORDERS + 1);
    const params = await begin(who);
    await run(params);
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "failed", reason: REPORT_REASONS.tooManyOrders, pages_done: 0 });
  });

  it("errors at once on parameters that aren't ours", async () => {
    const who = await member(0);
    const params = await begin(who);
    for (const bad of [{}, { ...params, from: "2025-13" }, { ...params, from: "2025-01", to: "2027-01" }, { ...params, to: "2024-12" }, { ...params, role: "admin" }]) {
      // Workflows puts its own message in place of ours; what matters is that it doesn't try again.
      expect((await run(bad, "errored")).error?.message).toContain("NonRetryableError");
    }
    expect((await reportOf(who, params.reportId))?.status).toBe("building");
  });
});

// ------------------------------------------------------------- authority

describe("whose report it is", () => {
  it("is refused if the person who started it has left, at whichever step that shows", async () => {
    const before = await member();
    const params = await begin(before);
    const scope = await scopeOf(before);
    await removeFromCompany(before);
    expect(await run(params)).toEqual({ output: { report_id: params.reportId, status: "refused" } });
    expect(await reportOf(before, params.reportId)).toMatchObject({ status: "refused", reason: REPORT_REASONS.starterLeft, pages_done: 0 });

    // They leave after the orders were counted: the next page isn't read.
    const during = await member();
    const second = await begin(during);
    await removeFromCompany(during);
    await run(second, "complete", (m) => m.mockStepResult({ name: "count the orders" }, { ok: true, value: scope }));
    expect(await reportOf(during, second.reportId)).toMatchObject({ status: "refused", pages_done: 0, summary: null });

    // They leave after everything was read: nothing is saved.
    const late = await member();
    const third = await begin(late);
    await removeFromCompany(late);
    await run(third, "complete", async (m) => {
      await m.mockStepResult({ name: "count the orders" }, { ok: true, value: scope });
      await m.mockStepResult({ name: "read page 1" }, { ok: true, value: { orders: 7, lastOrderId: scope.lastOrderId, months: [], products: [], customers: [] } });
    });
    expect(await reportOf(late, third.reportId)).toMatchObject({ status: "refused", summary: null });
  });

  it("never touches another company's report, or a colleague's", async () => {
    const a = await member();
    const b = await member();
    const bs = await begin(b);
    // A's envelope with B's report, and B's company with A's user.
    expect((await run({ ...bs, tenant: envelopeOf(a) })).output).toMatchObject({ status: "failed" });
    expect(await reportOf(b, bs.reportId)).toMatchObject({ status: "building", pages_total: null });
    // Someone in B's company can't build B's colleague's report either.
    const colleague = await signedUp("member", b.orgId);
    const forTenantRun = await forTenant(colleague, (db) => recordProgress(db, b.orgId, colleague.userId, bs.reportId, 1, 1), { write: true });
    expect(forTenantRun).toBe(false);
  });

  it("builds a dedicated company's report in its own database only", async () => {
    const who = await signedUp("member");
    await placeCompany(who.orgId, RETAIL);
    await seedOrders(who.orgId, 7, DEDICATED);
    const me: Identity = { ...who, tier: "dedicated", database: RETAIL };
    const params = await begin(me);
    await run(params, "waiting");
    expect((await reportOf(me, params.reportId))?.summary?.totals.orders).toBe(7);
    expect(await reportOf({ ...me, database: "HYPERDRIVE" }, params.reportId)).toBeUndefined();
  });
});

// ------------------------------------------------ approval and publishing

describe("approval and publishing", () => {
  const approvedBy = (admin: Identity | Record<string, unknown>) => (m: Modifier) =>
    m.mockEvent({ type: APPROVAL_EVENT, payload: "orgId" in admin ? { approver: envelopeOf(admin as Identity) } : admin });
  const demote = (who: Identity) => env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ? AND organizationId = ?").bind(who.userId, who.orgId).run();
  const published = (who: Identity, id: string) => reportOf(who, id);

  it("publishes once an admin approves, naming the admin", async () => {
    const who = await member();
    const admin = await signedUp("admin", who.orgId);
    const params = await begin(who);
    expect(await run(params, "complete", approvedBy(admin))).toEqual({ output: { report_id: params.reportId, status: "published" } });
    expect(await published(who, params.reportId)).toMatchObject({ status: "published", reason: null });
    const { rows } = await withOwner((db) => db.query("SELECT approved_by FROM reports WHERE org_id = $1 AND report_id = $2", [who.orgId, params.reportId]));
    expect(rows[0]).toEqual({ approved_by: admin.userId });
  });

  it("lets an admin approve their own report, and publishes once though the step is tried again", async () => {
    const admin = await member();
    await env.DB.prepare("UPDATE member SET role = 'admin' WHERE userId = ?").bind(admin.userId).run();
    const params = await begin(admin);
    await run(params, "complete", async (m) => {
      await approvedBy(admin)(m);
      await m.mockStepError({ name: "publish the report" }, new Error("lost connection"), 1);
    });
    expect((await published(admin, params.reportId))?.status).toBe("published");
  });

  it("expires after the wait, unpublished, with the summary kept", async () => {
    const who = await member();
    const params = await begin(who);
    expect((await run(params, "complete", (m) => m.forceEventTimeout({ name: "wait for approval" }))).output).toMatchObject({ status: "expired" });
    const report = await published(who, params.reportId);
    expect(report).toMatchObject({ status: "expired", reason: REPORT_REASONS.expired });
    expect(report?.summary?.totals.orders).toBe(7);
  });

  it("is refused if the approver was demoted or removed before publishing", async () => {
    for (const lose of [demote, removeFromCompany]) {
      const who = await member();
      const admin = await signedUp("admin", who.orgId);
      const params = await begin(who);
      await lose(admin);
      expect((await run(params, "complete", approvedBy(admin))).output).toMatchObject({ status: "refused" });
      expect(await published(who, params.reportId)).toMatchObject({ status: "refused", reason: REPORT_REASONS.approverLost });
    }
  });

  it("is refused if the person who started it left after it was built", async () => {
    const who = await member();
    const admin = await signedUp("admin", who.orgId);
    const params = await begin(who);
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, params.reportId);
    await instance.modify((m) => m.disableRetryDelays());
    await env.SALES_REPORTS.create({ id: params.reportId, params });
    await instance.waitForStepResult({ name: "save the report" });
    expect((await published(who, params.reportId))?.status).toBe("awaiting_approval");

    // They leave while it waits; then an admin approves it.
    await removeFromCompany(who);
    await (await env.SALES_REPORTS.get(params.reportId)).sendEvent({ type: APPROVAL_EVENT, payload: { approver: envelopeOf(admin) } });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ status: "refused" });
    expect(await published(who, params.reportId)).toMatchObject({ status: "refused", reason: REPORT_REASONS.starterLeftBeforePublish });
  });

  it("is refused for an approval from another company, or one not in our format", async () => {
    const other = await signedUp("admin");
    for (const approval of [other, { approver: "admin" }, { approved: true }]) {
      const who = await member();
      const params = await begin(who);
      expect((await run(params, "complete", approvedBy(approval))).output).toMatchObject({ status: "refused" });
      expect(await published(who, params.reportId)).toMatchObject({ status: "refused", reason: REPORT_REASONS.badApproval });
    }
  });
});

// ------------------------------------------------- a report over a year

describe("a report longer than a year", () => {
  // 14 months: the seeded orders in 2025, and the one on 2024-12-31.
  const LONG = { from: "2024-01", to: "2025-02" } as const;
  async function beginLong(who: Identity, confirmed?: boolean): Promise<ReportParams> {
    const { reportId } = await forTenant(who, (db) => beginReport(db, who.orgId, who.userId, LONG), { write: true });
    return { tenant: envelopeOf(who), reportId, ...LONG, ...(confirmed === undefined ? {} : { confirmed }) };
  }
  const answered = (responder: Identity, confirmed = true) => (m: Modifier) =>
    m.mockEvent({ type: CONFIRM_EVENT, payload: { responder: envelopeOf(responder), confirmed } });

  it("waits for a yes from its starter, then builds it from all 14 months", async () => {
    const who = await member();
    const params = await beginLong(who);
    await run(params, "waiting", answered(who));
    const report = await reportOf(who, params.reportId);
    expect(report?.status).toBe("awaiting_approval");
    expect(report?.summary?.totals.orders).toBe(8);
    expect(report?.summary?.by_month).toHaveLength(14);
  });

  it("doesn't ask again when the starter confirmed before it started", async () => {
    const who = await member();
    const params = await beginLong(who, true);
    // Asking would fail the run, and the report would never be saved.
    await run(params, "waiting", (m) => m.mockStepError({ name: "ask for confirmation" }, new Error("asked again")));
    expect((await reportOf(who, params.reportId))?.status).toBe("awaiting_approval");
  });

  it("is cancelled, reading nothing, for an answer from someone else or not in our format", async () => {
    const who = await member();
    for (const responder of [await signedUp("admin", who.orgId), await signedUp("admin")]) {
      const params = await beginLong(who);
      expect((await run(params, "complete", answered(responder))).output).toMatchObject({ status: "cancelled" });
      expect(await reportOf(who, params.reportId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.badAnswer, pages_done: 0 });
    }
    const params = await beginLong(who);
    await run(params, "complete", (m) => m.mockEvent({ type: CONFIRM_EVENT, payload: { confirmed: true } }));
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.badAnswer });
  });

  it("is cancelled when its starter is removed while it waits, even with no answer", async () => {
    const who = await member();
    const params = await beginLong(who);
    const scope = await forTenant(who, (db) => periodScope(db, who.orgId, LONG));
    // Counted and asked while they were a member; removed during the first round.
    await removeFromCompany(who);
    const output = await run(params, "complete", async (m) => {
      await m.mockStepResult({ name: "count the orders" }, { ok: true, value: scope });
      await m.mockStepResult({ name: "ask for confirmation" }, { ok: true, value: null });
      await m.forceEventTimeout({ name: "wait for confirmation 1" });
    });
    expect(output.output).toMatchObject({ status: "cancelled" });
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.starterLeftWhileWaiting, pages_done: 0 });
  });

  it("is cancelled after 24 hours with no answer", async () => {
    const who = await member();
    const params = await beginLong(who);
    const output = await run(params, "complete", async (m) => {
      for (let round = 1; round <= CONFIRM_ROUNDS; round++) {
        await m.forceEventTimeout({ name: `wait for confirmation ${round}` });
        // Each round's check really runs in the database; here the last one
        // does, and the earlier ones say "still waiting".
        if (round < CONFIRM_ROUNDS) await m.mockStepResult({ name: `check while waiting ${round}` }, { ok: true, value: "waiting" });
      }
    });
    expect(output.output).toMatchObject({ status: "cancelled" });
    expect(await reportOf(who, params.reportId)).toMatchObject({ status: "cancelled", reason: REPORT_REASONS.noAnswer, pages_done: 0 });
  });
});
