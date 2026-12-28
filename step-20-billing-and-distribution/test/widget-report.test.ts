import { describe, expect, it } from "vitest";
import {
  isBuilt,
  isWorking,
  outcomeText,
  periodText,
  pollEvery,
  progressOf,
  readReportStatus,
  readStart,
  type ReportView,
} from "../widgets/shared/report";

// The TaskStatus widget's helpers (widgets/shared/report.ts): what it makes
// of the results the host hands it, and how far along it shows a report.
// test/report-tasks.test.ts runs them on a real report's results.

const RUN = "7d0c5a52-3c1e-4bd4-9a51-2f4b8e6d9a10";

const view = (over: Partial<ReportView>): ReportView => ({
  runId: RUN,
  period: { from: "2025-01", to: "2025-12" },
  status: "building",
  currentStep: "Counting the orders",
  pagesDone: 0,
  pagesTotal: null,
  error: null,
  summary: null,
  ...over,
});

describe("readStart", () => {
  it("follows the run_id answer, the finished report and a task the host passes on", () => {
    expect(readStart({ content: [], structuredContent: { run_id: RUN, period: { from: "2025-01", to: "2025-03" }, status: "started" } })).toEqual({
      kind: "follow",
      runId: RUN,
      pollMs: null,
    });
    expect(readStart({ content: [], structuredContent: { run_id: RUN, totals: { orders: 7 } } })).toMatchObject({ kind: "follow", runId: RUN });
    expect(readStart({ resultType: "task", taskId: RUN, status: "working", pollIntervalMs: 5000 })).toEqual({ kind: "follow", runId: RUN, pollMs: 5000 });
  });

  it("reads the size question of a long report", () => {
    const answer = { content: [], structuredContent: { period: { from: "2024-01", to: "2025-02" }, months: 14, orders: 8, status: "needs_confirmation" } };
    expect(readStart(answer)).toEqual({ kind: "confirm", period: { from: "2024-01", to: "2025-02" }, months: 14, orders: 8 });
  });

  it("follows nothing from an error, a run ID that isn't one, or another shape", () => {
    for (const result of [
      { isError: true, content: [], structuredContent: { run_id: RUN } },
      { content: [], structuredContent: { run_id: "../other-company" } },
      { content: [], structuredContent: { status: "needs_confirmation", period: { from: "2024-01" } } },
      { content: [{ type: "text", text: "hello" }] },
      null,
      "run",
    ]) {
      expect(readStart(result)).toBeNull();
    }
  });
});

describe("readReportStatus", () => {
  it("reads get_report_status's result, with the short summary", () => {
    const read = readReportStatus({
      run_id: RUN,
      year: 2025,
      period: { from: "2025-01", to: "2025-12" },
      status: "awaiting_approval",
      current_step: "Waiting for an admin of your company to approve it",
      pages_done: 1,
      pages_total: 1,
      error: null,
      summary: {
        totals: { orders: 7, units: 30, revenue: "1234.50", customers: 5, products: 4 },
        best_month: { month: "2025-02", revenue: "800.00" },
        top_products: [{ product: "Basmati rice 5kg", revenue: "500.00", share_percent: 40.5 }],
        top_customers: [{ customer: "Quetta Grocers", revenue: "300.00", share_percent: 24.3 }],
      },
    });
    expect(read).toMatchObject({ runId: RUN, status: "awaiting_approval", pagesDone: 1, pagesTotal: 1 });
    expect(read?.summary).toEqual({
      orders: 7,
      units: 30,
      revenue: "1234.50",
      customers: 5,
      products: 4,
      bestMonth: { month: "2025-02", revenue: "800.00" },
      topProducts: [{ name: "Basmati rice 5kg", revenue: "500.00", share: 40.5 }],
      topCustomers: [{ name: "Quetta Grocers", revenue: "300.00", share: 24.3 }],
    });
  });

  it("refuses a result without a run ID or with an unknown status", () => {
    expect(readReportStatus({ status: "building" })).toBeNull();
    expect(readReportStatus({ run_id: RUN, status: "lost" })).toBeNull();
    expect(readReportStatus([])).toBeNull();
  });
});

describe("progressOf: the bar follows the Workflow's real steps", () => {
  it("moves at each stage, never backwards", () => {
    const fractions = [
      view({}),
      view({ pagesTotal: 4, pagesDone: 0, currentStep: "Reading orders: page 1 of 4" }),
      view({ pagesTotal: 4, pagesDone: 2 }),
      view({ pagesTotal: 4, pagesDone: 4 }),
      view({ pagesTotal: 4, pagesDone: 4, status: "awaiting_approval" }),
    ].map((v) => progressOf(v).fraction);
    expect(fractions).toEqual([0.05, 0.1, 0.5, 0.9, 1]);
  });

  it("names the stage happening now, and the page it is on", () => {
    const { stages } = progressOf(view({ pagesTotal: 4, pagesDone: 2 }));
    expect(stages).toEqual([
      { label: "Count the orders", state: "done" },
      { label: "Read the orders (page 2 of 4)", state: "now" },
      { label: "Add up and save the report", state: "next" },
    ]);
  });

  it("shows a long report paused for the user's confirmation", () => {
    const { fraction, stages } = progressOf(view({ status: "awaiting_confirmation", pagesTotal: 1 }));
    expect(fraction).toBe(0.1);
    expect(stages.map((s) => [s.label, s.state])).toEqual([
      ["Count the orders", "done"],
      ["Confirm the size", "now"],
      ["Read the orders (page 0 of 1)", "next"],
      ["Add up and save the report", "next"],
    ]);
  });

  it("marks where a stopped report stopped, and gives its reason", () => {
    const stopped = view({ status: "cancelled", pagesTotal: 2, error: "You cancelled this report before it was built." });
    expect(progressOf(stopped).stages.find((s) => s.state === "stopped")?.label).toBe("Read the orders (page 0 of 2)");
    expect(outcomeText(stopped)).toBe("You cancelled this report before it was built.");
    expect(outcomeText(view({ status: "failed" }))).toMatch(/stopped before it was built/);
  });

  it("knows when to keep asking and when the report can be shown", () => {
    expect(["building", "awaiting_confirmation"].every((s) => isWorking(s as ReportView["status"]))).toBe(true);
    expect(isWorking("awaiting_approval")).toBe(false);
    expect(isBuilt("published")).toBe(true);
    expect(isBuilt("cancelled")).toBe(false);
  });
});

describe("small things", () => {
  it("writes the months in words", () => {
    expect(periodText({ from: "2024-12", to: "2025-02" })).toBe("Dec 2024 to Feb 2025");
    expect(periodText({ from: "2025-03", to: "2025-03" })).toBe("Mar 2025");
    expect(periodText(null)).toBe("");
  });

  it("asks no more often than the task says, and never more than every 2 seconds", () => {
    expect(pollEvery(null)).toBe(5000);
    expect(pollEvery(8000)).toBe(8000);
    expect(pollEvery(100)).toBe(2000);
  });
});
