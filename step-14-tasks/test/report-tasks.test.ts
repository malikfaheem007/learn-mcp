import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { REPORT_REASONS } from "../src/report-workflow";
import { POLL_INTERVAL_MS, TASK_TTL_MS, TASKS_EXTENSION } from "../src/report-tasks";
import { RUN_REASONS } from "../src/report-status";
import { beginReport, yearPeriod, type ReportSummary } from "../src/sales-report";
import { salesSummary } from "../src/sales-summary";
import { callTool, connectAs, newIdentity, rpcAs, signedUp, textOf, type Identity } from "./helpers";
import { seedOrders } from "./report-seed";

// generate_sales_report as an MCP task, and tasks/get (src/report-tasks.ts),
// asked the way a client with the Tasks extension asks, with the real
// Workflow running behind them on this run's Neon branch.

vi.setConfig({ testTimeout: 90_000 });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const MODERN = { versionNegotiation: { mode: { pin: "2026-07-28" } } } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type TaskAnswer = {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs?: number;
  result?: { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };
  error?: { code: number; message: string };
};

// generate_sales_report from a client that declares the Tasks extension.
const generate = async (who: Identity, from: string, to: string, tasks = true) =>
  rpcAs(who, "tools/call", { name: "generate_sales_report", arguments: { from, to } }, { tasks });
const getTask = async (who: Identity, taskId: unknown) => rpcAs(who, "tasks/get", { taskId });
const task = (answer: { result?: Record<string, unknown> }) => answer.result as unknown as TaskAnswer;

// A signed-up member in a company with 7 orders, all in January and February
// 2025, plus one on 2024-12-31 and one on 2026-01-01.
async function withOrders(role: Identity["role"] = "member"): Promise<Identity> {
  const who = await signedUp(role);
  await seedOrders(who.orgId, 7);
  return who;
}

// The local Workflows engine, with no waits between tries. Keep it open while
// a run is needed: closing it removes the local runs.
const watchRuns = async () => {
  const runs = await introspectWorkflow(env.SALES_REPORTS);
  await runs.modifyAll((m) => m.disableRetryDelays());
  return runs;
};
type Runs = Awaited<ReturnType<typeof watchRuns>>;
// The first run a test starts. (A second create with the same ID, refused
// with already_exists, still shows up in the list, as a run that never starts.)
const firstRun = async (runs: Runs) => (await runs.get())[0]!;

const reportRows = (who: Identity) =>
  forTenant(who, async (db) => (await db.query<{ report_id: string; status: string }>("SELECT report_id, status FROM reports WHERE org_id = $1", [who.orgId])).rows);

// ------------------------------------------------------------- declaring it

describe("the Tasks extension", () => {
  it("is declared by the server, next to the Skills extension", async () => {
    const client = await connectAs(newIdentity("member"), MODERN);
    const extensions = client.getServerCapabilities()?.extensions ?? {};
    expect(Object.keys(extensions)).toEqual(expect.arrayContaining([TASKS_EXTENSION, "io.modelcontextprotocol/skills"]));
  });

  it("lists generate_sales_report as writing, destroying nothing, and taking only from and to", async () => {
    const { tools } = await (await connectAs(newIdentity("member"))).listTools();
    const tool = tools.find((t) => t.name === "generate_sales_report")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tool.inputSchema).toMatchObject({ required: ["from", "to"], additionalProperties: false });
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["from", "to"]);
    // A task isn't structured content, so the tool promises none.
    expect(tool.outputSchema).toBeUndefined();
  });
});

// ------------------------------------------------------------ the lifecycle

describe("a report as a task", () => {
  it("answers at once with a task, which tasks/get follows to the saved report", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, "2025-01", "2025-12"));
    expect(created).toMatchObject({ resultType: "task", ttlMs: TASK_TTL_MS });
    expect(["working", "completed"]).toContain(created.status);
    expect(created.taskId).toMatch(UUID);
    // A new task carries no result, even if it is quick.
    expect(created.result).toBeUndefined();

    // One ID for all three: the task, the report in Neon, the Workflow run.
    expect((await reportRows(me)).map((r) => r.report_id)).toEqual([created.taskId]);
    const run = await firstRun(runs);
    expect(await (await env.SALES_REPORTS.get(created.taskId)).status()).toBeDefined();

    // Straight away, the task can be read: it is durable before the answer.
    const early = task(await getTask(me, created.taskId));
    expect(early.taskId).toBe(created.taskId);
    if (early.status === "working") {
      expect(early.pollIntervalMs).toBe(POLL_INTERVAL_MS);
      expect(early.statusMessage).toBeTruthy();
    }

    await run.waitForStepResult({ name: "save the report" });
    const done = task(await getTask(me, created.taskId));
    expect(done.status).toBe("completed");
    expect(done.result?.isError).toBeUndefined();
    const report = done.result!.structuredContent as { run_id: string; period: unknown } & ReportSummary;
    expect(report.run_id).toBe(created.taskId);
    expect(report.period).toEqual({ from: "2025-01", to: "2025-12" });
    expect(report.totals.orders).toBe(7);
    expect(report.by_month).toHaveLength(12);
    expect(textOf(done.result!)).toContain("Totals: 7 orders");
    // It says how to see whether an admin approved it, since a finished task
    // doesn't change when that happens later.
    expect(textOf(done.result!)).toContain("get_report_status");
  });

  it("covers months across a year end, with the same figures as get_sales_summary", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, "2024-12", "2025-02"));
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });
    const report = task(await getTask(me, created.taskId)).result!.structuredContent as unknown as ReportSummary;
    expect(report.by_month.map((m) => m.month)).toEqual(["2024-12", "2025-01", "2025-02"]);

    const expected = await forTenant(me, (db) => salesSummary(db, me.orgId, "month", { from: "2024-12-01", to: "2025-02-28" }, 12));
    expect(report.totals).toMatchObject({ orders: expected.totals.orders, units: expected.totals.units, revenue: expected.totals.revenue });
    // The 2024-12-31 order is in it.
    expect(report.by_month[0]!.orders).toBe(1);
  });

  it("gives the same task for the same months, and a calendar year is the same report start_sales_report makes", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const one = task(await generate(me, "2025-01", "2025-06"));
    const two = task(await generate(me, "2025-01", "2025-06"));
    expect(two.taskId).toBe(one.taskId);

    const year = await callTool(me, "start_sales_report", { year: 2025 });
    const asTask = task(await generate(me, "2025-01", "2025-12"));
    expect(asTask.taskId).toBe(year.structuredContent?.run_id);
    expect(await reportRows(me)).toHaveLength(2);
  });

  it("is a completed task with an error result when there is nothing to report", async () => {
    await using runs = await watchRuns();
    const me = await signedUp("member");
    const created = task(await generate(me, "2025-01", "2025-03"));
    await (await firstRun(runs)).waitForStatus("complete");
    const done = task(await getTask(me, created.taskId));
    expect(done).toMatchObject({ status: "completed", statusMessage: REPORT_REASONS.noOrders });
    expect(done.result?.isError).toBe(true);
    expect(textOf(done.result!)).toContain(REPORT_REASONS.noOrders);
  });

  it("is a failed task, with a JSON-RPC error, when its run is gone", async () => {
    const me = await withOrders();
    // Recorded, but its run never started.
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, { from: "2025-03", to: "2025-04" }), { write: true });
    const answer = task(await getTask(me, reportId));
    expect(answer).toMatchObject({ status: "failed", error: { code: -32603, message: RUN_REASONS.missing } });
  });
});

// ------------------------------------------------------------- the fallback

describe("a client without the Tasks extension", () => {
  it("gets a run_id that the step 13 tools follow, from either protocol version", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const old = await callTool(me, "generate_sales_report", { from: "2025-01", to: "2025-03" });
    expect(old.isError).toBeFalsy();
    expect(old.structuredContent).toMatchObject({ period: { from: "2025-01", to: "2025-03" }, status: "started" });
    const runId = old.structuredContent?.run_id as string;
    expect(textOf(old)).toContain("get_report_status");

    // Built first: the local Workflows engine (unlike Cloudflare) spoils a run
    // that is being watched when a second create with its ID arrives.
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });

    // On 2026-07-28 too, a client that didn't declare Tasks gets no task.
    const modern = await generate(me, "2025-01", "2025-03", false);
    expect(modern.result).toMatchObject({ structuredContent: { run_id: runId, status: "already_built" } });
    expect(modern.result?.resultType).not.toBe("task");

    const status = await callTool(me, "get_report_status", { run_id: runId });
    expect(status.structuredContent).toMatchObject({ run_id: runId, year: null, period: { from: "2025-01", to: "2025-03" }, status: "awaiting_approval" });
    expect(textOf(status)).toContain("for 2025-01 to 2025-03");
  });
});

// ------------------------------------------------- periods it can't report

describe("a period it can't report", () => {
  it("is refused before anything is recorded or started", async () => {
    const me = await withOrders();
    const nextYear = new Date().getUTCFullYear() + 1;
    for (const [from, to, says] of [
      ["2025-06", "2025-01", "from must not be after to"],
      ["2024-01", "2026-01", "at most 24 months"],
      [`${nextYear}-01`, `${nextYear}-02`, "hasn't started yet"],
    ] as const) {
      const answer = await generate(me, from, to);
      expect(answer.result?.isError, `${from} to ${to}`).toBe(true);
      expect(JSON.stringify(answer.result)).toContain(says);
    }
    for (const bad of [{ from: "2025-13", to: "2025-12" }, { from: "2025-01" }, { from: "2025-01", to: "2025-02", org_id: "other" }]) {
      const answer = await rpcAs(me, "tools/call", { name: "generate_sales_report", arguments: bad });
      expect(answer.result?.isError ?? answer.error !== undefined, JSON.stringify(bad)).toBe(true);
    }
    expect(await reportRows(me)).toEqual([]);
  });
});

// --------------------------------------------------------- whose task it is

describe("tasks/get", () => {
  it("gives another company's task, a colleague's, and unknown IDs the same not-found", async () => {
    await using runs = await watchRuns();
    const owner = await withOrders();
    const created = task(await generate(owner, "2025-01", "2025-02"));
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });

    const colleague = await signedUp("admin", owner.orgId);
    const stranger = await withOrders("admin");
    const answers = [
      await getTask(stranger, created.taskId),
      await getTask(colleague, created.taskId),
      await getTask(owner, crypto.randomUUID()),
      await getTask(owner, "not-a-task-id"),
    ];
    for (const answer of answers) {
      expect(answer.result).toBeUndefined();
      expect(answer.error).toEqual({ code: -32602, message: "Task not found" });
    }
    // The owner still reads it, and nothing above changed it.
    expect(task(await getTask(owner, created.taskId)).status).toBe("completed");
  });

  it("never quotes the database's error text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const me = await withOrders();
    const { reportId } = await forTenant(me, (db) => beginReport(db, me.orgId, me.userId, yearPeriod(2025)), { write: true });
    // As if the company's database couldn't be reached.
    const answer = await getTask({ ...me, database: "HYPERDRIVE_MISSING" }, reportId);
    expect(answer.error?.code).toBe(-32603);
    expect(answer.error?.message).not.toMatch(/HYPERDRIVE|connect|ECONN/i);
  });
});
