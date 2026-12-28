import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../src/db";
import { REPORT_REASONS } from "../src/report-workflow";
import { CONFIRM_KEY, POLL_INTERVAL_MS, TASK_TTL_MS, TASKS_EXTENSION } from "../src/report-tasks";
import { RUN_REASONS } from "../src/report-status";
import { beginReport, yearPeriod, type ReportSummary } from "../src/sales-report";
import { salesSummary } from "../src/sales-summary";
import { callTool, connectAs, newIdentity, rpcAs, signedUp, textOf, type Identity } from "./helpers";
import { seedOrders } from "./report-seed";
import { WIDGETS } from "../src/widgets";
import { isBuilt, progressOf, readReportStatus, readStart } from "../widgets/shared/report";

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
const cancelTask = async (who: Identity, taskId: unknown) => rpcAs(who, "tasks/cancel", { taskId });
// The user's answer to the confirmation form, as an elicitation result.
const answerTask = async (who: Identity, taskId: string, confirm: boolean, action: "accept" | "decline" = "accept") =>
  rpcAs(who, "tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: action === "accept" ? { action, content: { confirm } } : { action } } });

// 14 months, holding 8 of the seeded orders (2024-12-31 and January and
// February 2025): longer than a year, so it asks first.
const LONG = { from: "2024-01", to: "2025-02" } as const;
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

  it("lists generate_sales_report as writing, destroying nothing, and taking only from, to, confirm_large and the plan confirmation", async () => {
    const { tools } = await (await connectAs(newIdentity("member"))).listTools();
    const tool = tools.find((t) => t.name === "generate_sales_report")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(tool.inputSchema).toMatchObject({ required: ["from", "to"], additionalProperties: false });
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["from", "to", "confirm_large", "confirmation"]);
    // A task isn't structured content, so the tool promises none.
    expect(tool.outputSchema).toBeUndefined();
    // Its screen: the TaskStatus widget.
    expect(tool._meta?.ui).toMatchObject({ resourceUri: WIDGETS.taskStatus.uri });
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

// ------------------------------------------- confirming a long report

describe("a report longer than a year", () => {
  it("asks its starter to confirm the size with a form, and is built once they say yes", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    expect(created.status).toBe("working");
    const run = await firstRun(runs);
    await run.waitForStepResult({ name: "ask for confirmation" });

    const asking = task(await getTask(me, created.taskId)) as TaskAnswer & { inputRequests: Record<string, { method: string; params: Record<string, unknown> }> };
    expect(asking.status).toBe("input_required");
    const form = asking.inputRequests[CONFIRM_KEY]!;
    expect(form.method).toBe("elicitation/create");
    expect(form.params).toMatchObject({ mode: "form", requestedSchema: { type: "object", required: ["confirm"] } });
    // It states the size: the months and the orders.
    expect(form.params.message).toContain("14 months (2024-01 to 2025-02) and 8 orders");
    // Nothing is read before the answer.
    expect((await reportRows(me))[0]?.status).toBe("awaiting_confirmation");

    expect(await answerTask(me, created.taskId, true)).toMatchObject({ result: {} });
    await run.waitForStepResult({ name: "save the report" });
    const done = task(await getTask(me, created.taskId));
    expect(done.status).toBe("completed");
    expect((done.result!.structuredContent as unknown as ReportSummary).totals.orders).toBe(8);
    // An answer to a question it no longer asks is ignored.
    expect(await answerTask(me, created.taskId, false)).toMatchObject({ result: {} });
    expect(task(await getTask(me, created.taskId)).status).toBe("completed");
  });

  it("is cancelled, with no orders read, when the starter says no", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    const run = await firstRun(runs);
    await run.waitForStepResult({ name: "ask for confirmation" });
    await answerTask(me, created.taskId, false, "decline");
    await run.waitForStatus("complete");
    expect(task(await getTask(me, created.taskId))).toMatchObject({ status: "cancelled", statusMessage: REPORT_REASONS.declined });
  });

  it("takes an answer only from its starter: a colleague's or another company's isn't even found", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    await (await firstRun(runs)).waitForStepResult({ name: "ask for confirmation" });
    for (const other of [await signedUp("admin", me.orgId), await withOrders("admin")]) {
      expect((await answerTask(other, created.taskId, true)).error).toEqual({ code: -32602, message: "Task not found" });
    }
    // The starter's own answer in the wrong shape is refused, and changes nothing.
    for (const wrong of [{ method: "elicitation/create", result: { action: "accept" } }, { action: "accept", content: { confirm: "yes" } }]) {
      const answer = await rpcAs(me, "tasks/update", { taskId: created.taskId, inputResponses: { [CONFIRM_KEY]: wrong } });
      expect(answer.error?.code).toBe(-32602);
    }
    expect(task(await getTask(me, created.taskId)).status).toBe("input_required");
  });

  it("is cancelled with a reason when its starter was removed before the answer reached it", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    const run = await firstRun(runs);
    await run.waitForStepResult({ name: "ask for confirmation" });
    // Removed after this request passed the token check: the run checks
    // again when the answer arrives, and stops.
    await env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(me.userId).run();
    await answerTask(me, created.taskId, true);
    await run.waitForStatus("complete");
    const row = await forTenant(me, async (db) => (await db.query("SELECT status, reason, pages_done FROM reports WHERE org_id = $1", [me.orgId])).rows[0]);
    expect(row).toEqual({ status: "cancelled", reason: REPORT_REASONS.starterLeftWhileWaiting, pages_done: 0 });
  });

  it("without tasks, says the size and starts nothing until called again with confirm_large", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const first = await callTool(me, "generate_sales_report", LONG);
    expect(first.structuredContent).toEqual({ period: LONG, months: 14, orders: 8, status: "needs_confirmation" });
    expect(textOf(first)).toContain("confirm_large: true");
    expect(await reportRows(me)).toEqual([]);

    const second = await callTool(me, "generate_sales_report", { ...LONG, confirm_large: true });
    expect(second.structuredContent).toMatchObject({ status: "started" });
    // The yes was given already, so the run builds it without asking again.
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });
    expect((await reportRows(me))[0]?.status).toBe("awaiting_approval");
  });

  it("asks a Tasks client even if the model sets confirm_large on its own", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const answer = await rpcAs(me, "tools/call", { name: "generate_sales_report", arguments: { ...LONG, confirm_large: true } });
    await (await firstRun(runs)).waitForStepResult({ name: "ask for confirmation" });
    expect(task(await getTask(me, task(answer).taskId)).status).toBe("input_required");
  });
});

// ------------------------------------------------------------ cancelling

describe("tasks/cancel", () => {
  it("cancels a task that waits, and terminates its Workflow run", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    const run = await firstRun(runs);
    await run.waitForStepResult({ name: "ask for confirmation" });

    expect(await cancelTask(me, created.taskId)).toMatchObject({ result: {} });
    await run.waitForStatus("terminated");
    expect(task(await getTask(me, created.taskId))).toMatchObject({ status: "cancelled", statusMessage: REPORT_REASONS.cancelledByUser });
    // Cancelling again changes nothing.
    expect(await cancelTask(me, created.taskId)).toMatchObject({ result: {} });
  });

  it("cancels a task while its report is still being built, and terminates its Workflow run", async () => {
    // Here the retry delays are real, and counting the orders keeps failing:
    // the run sits between tries, still building, like a run on a slow day.
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll((m) => m.mockStepError({ name: "count the orders" }, new Error("slow database")));
    const me = await withOrders();
    const created = task(await generate(me, "2025-01", "2025-02"));
    const run = await firstRun(runs);
    await run.waitForStatus("running");
    expect(task(await getTask(me, created.taskId)).status).toBe("working");

    expect(await cancelTask(me, created.taskId)).toMatchObject({ result: {} });
    await run.waitForStatus("terminated");
    expect((await (await env.SALES_REPORTS.get(created.taskId)).status()).status).toBe("terminated");
    expect(task(await getTask(me, created.taskId))).toMatchObject({ status: "cancelled", statusMessage: REPORT_REASONS.cancelledByUser });
    const row = await forTenant(me, async (db) => (await db.query("SELECT status, pages_done FROM reports WHERE org_id = $1", [me.orgId])).rows[0]);
    expect(row).toEqual({ status: "cancelled", pages_done: 0 });
  });

  it("leaves a finished task, and its run waiting for approval, as they are", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, "2025-01", "2025-02"));
    const run = await firstRun(runs);
    await run.waitForStepResult({ name: "save the report" });
    expect(await cancelTask(me, created.taskId)).toMatchObject({ result: {} });
    expect(task(await getTask(me, created.taskId)).status).toBe("completed");
    expect((await (await env.SALES_REPORTS.get(created.taskId)).status()).status).not.toBe("terminated");
  });

  it("refuses another company's task, or a colleague's, and leaves it running", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, LONG.from, LONG.to));
    await (await firstRun(runs)).waitForStepResult({ name: "ask for confirmation" });
    for (const other of [await withOrders("admin"), await signedUp("admin", me.orgId)]) {
      expect((await cancelTask(other, created.taskId)).error).toEqual({ code: -32602, message: "Task not found" });
    }
    expect(task(await getTask(me, created.taskId)).status).toBe("input_required");
  });
});

// ------------------------------------------------------ the TaskStatus widget

describe("the TaskStatus widget, on a real report", () => {
  it("follows the run_id answer with get_report_status, as the widget does, to the finished report", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    // What the host hands the widget from a client without Tasks.
    const start = readStart(await callTool(me, "generate_sales_report", { from: "2025-01", to: "2025-03" }));
    expect(start).toMatchObject({ kind: "follow" });
    const runId = start?.kind === "follow" ? start.runId : "";
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });

    // The widget's own call, through the host, as the same user.
    const view = readReportStatus((await callTool(me, "get_report_status", { run_id: runId })).structuredContent);
    expect(view).toMatchObject({ runId, status: "awaiting_approval", period: { from: "2025-01", to: "2025-03" } });
    expect(isBuilt(view!.status)).toBe(true);
    expect(progressOf(view!).fraction).toBe(1);
    expect(view!.summary?.orders).toBe(7);
    expect(view!.summary?.topProducts.length).toBeGreaterThan(0);

    // Another company's widget, given this run ID, reads nothing.
    const other = await withOrders("admin");
    const theirs = await callTool(other, "get_report_status", { run_id: runId });
    expect(theirs.isError).toBe(true);
    expect(readReportStatus(theirs.structuredContent)).toBeNull();
  });

  it("reads the finished task's result as the report to follow", async () => {
    await using runs = await watchRuns();
    const me = await withOrders();
    const created = task(await generate(me, "2025-01", "2025-02"));
    await (await firstRun(runs)).waitForStepResult({ name: "save the report" });
    const done = task(await getTask(me, created.taskId));
    expect(readStart(done.result)).toMatchObject({ kind: "follow", runId: created.taskId });
    // And the task itself, if a host hands that over instead.
    expect(readStart(created)).toMatchObject({ kind: "follow", runId: created.taskId, pollMs: POLL_INTERVAL_MS });
  });

  it("reads the size question of a long report from a client without Tasks", async () => {
    const me = await withOrders();
    expect(readStart(await callTool(me, "generate_sales_report", LONG))).toEqual({ kind: "confirm", period: LONG, months: 14, orders: 8 });
  });
});
