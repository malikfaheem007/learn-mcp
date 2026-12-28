import { introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { describeReport, RUN_REASONS, statusOf, type ReportRow, type ReportStatus } from "../src/report-status";
import { beginReport, yearPeriod } from "../src/sales-report";
import { envelopeOf } from "../src/tenant";
import { callConfirmed, callTool, connectAs, newIdentity, signedUp, textOf, type Identity } from "./helpers";
import { withOwner } from "./owner-db";
import { seedOrders } from "./report-seed";

// start_sales_report and get_report_status (src/report-tools.ts), called as
// Claude or ChatGPT would, with the real Workflow running behind them on this
// run's Neon branch. test/report-workflow.test.ts tests the run itself.

const YEAR = 2025;
vi.setConfig({ testTimeout: 90_000 });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const start = (who: Identity, year = YEAR) => callTool(who, "start_sales_report", { year });
const status = async (who: Identity, args: Record<string, unknown> = {}) => {
  const result = await callTool(who, "get_report_status", args);
  return { result, text: textOf(result), report: result.structuredContent as ReportStatus | undefined };
};
const runIdOf = (result: Awaited<ReturnType<typeof start>>) => result.structuredContent?.run_id as string;

// A signed-up person in a company with 7 orders in 2025.
async function withOrders(role: Identity["role"] = "member"): Promise<Identity> {
  const who = await signedUp(role);
  await seedOrders(who.orgId, 7);
  return who;
}

type Runs = Awaited<ReturnType<typeof introspectWorkflow>>;

// Starts a report through the tool and waits until it is built and waiting for
// approval. The caller keeps `runs` open while it needs the run: closing it
// removes the local run.
async function startAndBuild(who: Identity, runs: Runs): Promise<string> {
  const started = await start(who);
  expect(started.structuredContent?.status).toBe("started");
  const all = await runs.get();
  await all[all.length - 1]!.waitForStepResult({ name: "save the report" });
  return runIdOf(started);
}
const watchRuns = async () => {
  const runs = await introspectWorkflow(env.SALES_REPORTS);
  await runs.modifyAll((m) => m.disableRetryDelays());
  return runs;
};

// --------------------------------------------------------------- the tools

describe("the tools as listed", () => {
  it("start_sales_report writes but destroys nothing, and takes only a year up to this one and the plan confirmation", async () => {
    const { tools } = await (await connectAs(newIdentity("member"))).listTools();
    const startTool = tools.find((t) => t.name === "start_sales_report")!;
    expect(startTool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(startTool.inputSchema.properties ?? {})).toEqual(["year", "confirmation"]);
    const statusTool = tools.find((t) => t.name === "get_report_status")!;
    expect(statusTool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(Object.keys(statusTool.inputSchema.properties ?? {})).toEqual(["run_id"]);
    const approveTool = tools.find((t) => t.name === "approve_report")!;
    expect(approveTool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(Object.keys(approveTool.inputSchema.properties ?? {})).toEqual(["run_id", "confirmation"]);

    const someone = newIdentity("member");
    for (const year of [1999, new Date().getUTCFullYear() + 1, "2025", 2025.5]) {
      expect((await callTool(someone, "start_sales_report", { year })).isError, String(year)).toBe(true);
    }
    expect((await callTool(someone, "get_report_status", { run_id: "not-an-id" })).isError).toBe(true);
  });
});

// ------------------------------------------------------------ a report run

describe("a report from start to finish", () => {
  it("answers at once with a run ID, then shows the steps and a short summary", async () => {
    const me = await withOrders();
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.disableRetryDelays());

    const started = await start(me);
    const run_id = runIdOf(started);
    expect(started.structuredContent).toEqual({ run_id, year: YEAR, status: "started" });
    expect(textOf(started)).toContain("NOT ready");

    // Straight away it is building, with no figures.
    const early = await status(me, { run_id });
    expect(early.report).toMatchObject({ run_id, status: "building", summary: null, error: null });

    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save the report" });

    // Leaving out the ID gives the latest one this person started.
    const done = await status(me);
    expect(done.report).toMatchObject({
      run_id,
      year: YEAR,
      status: "awaiting_approval",
      current_step: "Waiting for an admin of your company to approve it",
      pages_done: 1,
      pages_total: 1,
      error: null,
      started_by_you: true,
    });
    expect(done.report!.summary!.totals.orders).toBe(7);
    expect(done.report!.summary!.top_products.length).toBeLessThanOrEqual(3);
    expect(done.report!.summary!.best_month).not.toBeNull();
    expect(done.text).toContain("approve_report");
  });

  it("starts one run for the same year, however often it is asked", async () => {
    const me = await withOrders();
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.disableRetryDelays());

    const [one, two] = await Promise.all([start(me), start(me)]);
    expect(runIdOf(one)).toBe(runIdOf(two));
    const instances = await runs.get();
    expect(instances).toHaveLength(1);
    await instances[0]!.waitForStepResult({ name: "save the report" });

    const again = await start(me);
    expect(again.structuredContent).toEqual({ run_id: runIdOf(one), year: YEAR, status: "already_built" });
    // Another year is another report.
    const other = await start(me, YEAR - 1);
    expect(runIdOf(other)).not.toBe(runIdOf(one));
    for (const run of await runs.get()) await run.waitForStepResult({ name: "save the report" });
  });

  it("starts the run of a report that was recorded but never started", async () => {
    const me = await withOrders();
    // As if the call stopped between saving the row and creating the run.
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, yearPeriod(YEAR)), { write: true });
    const before = await status(me, { run_id: reportId });
    expect(before.report).toMatchObject({ status: "building", current_step: "Not started", error: RUN_REASONS.missing });

    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const started = await start(me);
    expect(started.structuredContent).toEqual({ run_id: reportId, year: YEAR, status: "started" });
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save the report" });
    expect((await status(me)).report?.status).toBe("awaiting_approval");
  });

  it("says failed for a run that died without marking its report, and the next start begins a new one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const me = await withOrders();
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, yearPeriod(YEAR)), { write: true });
    // Every step fails, even the one that would mark the report failed. (The
    // introspector is kept to the end: disposing it removes the local run.)
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "count the orders" }, new Error("lost connection"));
      await m.mockStepError({ name: "record the failure" }, new Error("lost connection"));
    });
    await env.SALES_REPORTS.create({ id: reportId, params: { tenant: envelopeOf(me), reportId, ...yearPeriod(YEAR) } });
    await instance.waitForStatus("errored");
    const dead = await status(me, { run_id: reportId });
    expect(dead.report).toMatchObject({ status: "failed", current_step: "Stopped", error: RUN_REASONS.broken, summary: null });

    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const restarted = await start(me);
    expect(restarted.structuredContent?.status).toBe("started");
    expect(runIdOf(restarted)).not.toBe(reportId);
    const [run] = await runs.get();
    await run!.waitForStepResult({ name: "save the report" });
    // The old report is now marked failed in Neon too.
    expect((await status(me, { run_id: reportId })).report).toMatchObject({ status: "failed", error: RUN_REASONS.broken });
  });

  it("says what is wrong when the year has no orders", async () => {
    const me = await signedUp("member");
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    const run_id = runIdOf(await start(me));
    const [run] = await runs.get();
    await run!.waitForStatus("complete");
    const { report, text } = await status(me, { run_id });
    expect(report).toMatchObject({ status: "failed", current_step: "Stopped" });
    expect(report?.error).toContain("no orders");
    expect(text).toContain("was stopped");
  });
});

// -------------------------------------------------------------- who sees it

describe("whose report it is", () => {
  it("is for the starter and the admins until it is published, then for the whole company", async () => {
    const starter = await withOrders();
    await using runs = await watchRuns();
    const run_id = await startAndBuild(starter, runs);
    const colleague = await signedUp("member", starter.orgId);
    const admin = await signedUp("admin", starter.orgId);
    const nobodys = await status(colleague, { run_id: crypto.randomUUID() });

    // A colleague gets the same answer as for an ID nobody has.
    const hidden = await status(colleague, { run_id });
    expect(hidden.result.isError).toBe(true);
    expect(hidden.result).toEqual(nobodys.result);
    // Their own latest is not someone else's report.
    expect((await status(colleague)).text).toContain("haven't started any sales reports");
    // An admin, who approves it, sees it.
    expect((await status(admin, { run_id })).report).toMatchObject({ run_id, status: "awaiting_approval", started_by_you: false });

    await withOwner((db) =>
      db.query("UPDATE reports SET status = 'published', approved_by = $3 WHERE org_id = $1 AND report_id = $2", [starter.orgId, run_id, admin.userId]),
    );
    expect((await status(colleague, { run_id })).report).toMatchObject({ run_id, status: "published", current_step: "Published" });
  });

  it("finds nothing of another company's, even as an admin, and starts a separate report there", async () => {
    const a = await withOrders("admin");
    const b = await withOrders("admin");
    await using runs = await watchRuns();
    const bs = await startAndBuild(b, runs);
    const seen = await status(a, { run_id: bs });
    expect(seen.result).toEqual((await status(a, { run_id: crypto.randomUUID() })).result);
    const own = await startAndBuild(a, runs);
    expect(own).not.toBe(bs);
    expect((await status(b, { run_id: bs })).report?.summary?.totals.orders).toBe(7);
  });
});

// ------------------------------------------------------------ approval

describe("approve_report", () => {
  // Publishing is confirmed first (step 16): given, as a model does once the user agrees.
  const approve = (who: Identity, run_id: string) => callConfirmed(who, "approve_report", { run_id });

  it("publishes a colleague's report when an admin approves, and only then shows it to the company", async () => {
    const starter = await withOrders();
    const admin = await signedUp("admin", starter.orgId);
    const colleague = await signedUp("member", starter.orgId);
    await using runs = await watchRuns();
    const run_id = await startAndBuild(starter, runs);
    expect((await status(colleague, { run_id })).result.isError).toBe(true);

    const sent = await approve(admin, run_id);
    expect(sent.structuredContent).toEqual({ run_id, status: "approval_sent" });
    expect(textOf(sent)).toContain("get_report_status");
    const [run] = await runs.get();
    await run!.waitForStatus("complete");

    expect((await status(colleague, { run_id })).report).toMatchObject({ run_id, status: "published", current_step: "Published", started_by_you: false });
    // Again: nothing is sent, and nothing changes.
    expect((await approve(admin, run_id)).structuredContent).toEqual({ run_id, status: "already_published" });
    // A published report no longer blocks a new one for that year.
    expect((await start(starter)).structuredContent?.status).toBe("started");
  });

  it("is for admins only: a member's approval sends nothing", async () => {
    const starter = await withOrders();
    await using runs = await watchRuns();
    const run_id = await startAndBuild(starter, runs);
    for (const who of [starter, await signedUp("member", starter.orgId)]) {
      const refused = await approve(who, run_id);
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("Not allowed (403)");
    }
    expect((await status(starter, { run_id })).report?.status).toBe("awaiting_approval");
    const [run] = await runs.get();
    expect(run).toBeDefined();
  });

  it("can't approve a report that is still being built", async () => {
    const me = await withOrders("admin");
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, yearPeriod(YEAR)), { write: true });
    const early = await approve(me, reportId);
    expect(early.isError).toBe(true);
    expect(textOf(early)).toContain("still being built");
  });

  it("closes a waiting report whose run has ended, so a new one can start", async () => {
    const me = await withOrders("admin");
    // A report saved as waiting, with no run behind it any more.
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, yearPeriod(YEAR)), { write: true });
    await withOwner((db) =>
      db.query("UPDATE reports SET status = 'awaiting_approval', summary = $3::jsonb, pages_total = 1, pages_done = 1 WHERE org_id = $1 AND report_id = $2",
        [me.orgId, reportId, JSON.stringify({ totals: { orders: 7, units: 7, revenue: "70.00", customers: 1, products: 1 }, by_month: [], top_products: [], top_customers: [] })]),
    );
    const ended = await approve(me, reportId);
    expect(textOf(ended)).toBe(RUN_REASONS.ended);
    expect((await status(me, { run_id: reportId })).report).toMatchObject({ status: "failed", error: RUN_REASONS.ended });
  });

  it("answers another company's run ID as one nobody has, and sends nothing to it", async () => {
    const a = await withOrders("admin");
    const b = await withOrders();
    await using runs = await watchRuns();
    const bs = await startAndBuild(b, runs);
    const tried = await approve(a, bs);
    expect(tried.isError).toBe(true);
    expect(tried).toEqual(await approve(a, crypto.randomUUID()));
    expect((await status(b, { run_id: bs })).report?.status).toBe("awaiting_approval");
  });
});

// ------------------------------------------------------------ the wording

describe("the status in words", () => {
  const row = (over: Partial<ReportRow>): ReportRow => ({
    report_id: "r",
    year: YEAR,
    from_month: "2025-01",
    to_month: "2025-12",
    status: "building",
    mine: true,
    pages_done: 0,
    pages_total: null,
    orders_total: null,
    summary: null,
    reason: null,
    created_at: new Date(0),
    updated_at: new Date(0),
    ...over,
  });

  it("names the step from the row", () => {
    expect(statusOf(row({}), "alive").current_step).toBe("Counting the orders");
    expect(statusOf(row({ pages_done: 1, pages_total: 3 }), "alive").current_step).toBe("Reading orders: page 2 of 3");
    expect(statusOf(row({ pages_done: 3, pages_total: 3 }), "alive").current_step).toBe("Adding up the totals and saving the report");
    // Cloudflare couldn't be asked: it says what the row says, and no error.
    expect(statusOf(row({ pages_done: 1, pages_total: 3 }), "unknown")).toMatchObject({ status: "building", error: null });
    expect(statusOf(row({ status: "refused", reason: "They left." }), "alive")).toMatchObject({ current_step: "Stopped", error: "They left." });
  });

  it("gives no figures while it is building", () => {
    const text = describeReport(statusOf(row({ pages_done: 1, pages_total: 3 }), "alive"));
    expect(text).toContain("don't give any figures");
    expect(text).not.toContain("Totals");
  });
});
