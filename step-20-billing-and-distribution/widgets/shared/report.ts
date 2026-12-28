import { formatAmount } from "./format";
import { monthLabel } from "./sales";

// Plain functions for the TaskStatus widget: read what generate_sales_report
// and get_report_status return, and work out how far the report has got. No
// React and no DOM (tested in test/widget-report.test.ts).

export type ReportStatusName =
  | "building"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

const STATUSES: readonly ReportStatusName[] = [
  "building",
  "awaiting_confirmation",
  "awaiting_approval",
  "published",
  "refused",
  "expired",
  "failed",
  "cancelled",
];

export interface Period {
  from: string;
  to: string;
}

export interface Ranked {
  name: string;
  revenue: string;
  share: number;
}

// get_report_status's structuredContent, as the widget uses it.
export interface ReportView {
  runId: string;
  period: Period | null;
  status: ReportStatusName;
  currentStep: string;
  pagesDone: number;
  pagesTotal: number | null;
  error: string | null;
  summary: {
    orders: number;
    units: number;
    revenue: string;
    customers: number;
    products: number;
    bestMonth: { month: string; revenue: string } | null;
    topProducts: Ranked[];
    topCustomers: Ranked[];
  } | null;
}

// What the first tool result tells the widget to do next.
export type Start =
  // Follow this report with get_report_status.
  | { kind: "follow"; runId: string; pollMs: number | null }
  // A report over a year, from a client without Tasks: nothing has started.
  | { kind: "confirm"; period: Period; months: number; orders: number };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

export function readPeriod(v: unknown): Period | null {
  if (!isRecord(v)) return null;
  const from = str(v.from);
  const to = str(v.to);
  return from && to && MONTH.test(from) && MONTH.test(to) ? { from, to } : null;
}

// Reads the result the host hands the widget. It may be:
//   - the run_id answer (a client without Tasks),
//   - the finished report, the task's result (run_id plus the summary),
//   - the task itself, if a host passes it on (its taskId is the run ID),
//   - the size question for a report over a year.
// Anything else (an error, another shape) is null.
export function readStart(result: unknown): Start | null {
  if (!isRecord(result) || result.isError === true) return null;
  const s = isRecord(result.structuredContent) ? result.structuredContent : {};
  if (s.status === "needs_confirmation") {
    const period = readPeriod(s.period);
    const months = num(s.months);
    const orders = num(s.orders);
    return period && months !== null && orders !== null ? { kind: "confirm", period, months, orders } : null;
  }
  const runId = str(s.run_id) ?? str(result.taskId);
  if (!runId || !UUID.test(runId)) return null;
  return { kind: "follow", runId, pollMs: num(result.pollIntervalMs) };
}

const ranked = (rows: unknown, name: "product" | "customer"): Ranked[] =>
  Array.isArray(rows)
    ? rows.filter(isRecord).map((r) => ({ name: String(r[name] ?? ""), revenue: String(r.revenue ?? "0"), share: num(r.share_percent) ?? 0 }))
    : [];

// Reads get_report_status's structuredContent; null if it isn't one.
export function readReportStatus(structured: unknown): ReportView | null {
  if (!isRecord(structured)) return null;
  const runId = str(structured.run_id);
  const status = structured.status;
  if (!runId || typeof status !== "string" || !STATUSES.includes(status as ReportStatusName)) return null;
  const s = isRecord(structured.summary) ? structured.summary : null;
  const t = s && isRecord(s.totals) ? s.totals : null;
  const best = s && isRecord(s.best_month) ? s.best_month : null;
  return {
    runId,
    period: readPeriod(structured.period),
    status: status as ReportStatusName,
    currentStep: str(structured.current_step) ?? "",
    pagesDone: num(structured.pages_done) ?? 0,
    pagesTotal: num(structured.pages_total),
    error: str(structured.error),
    summary:
      s && t
        ? {
            orders: num(t.orders) ?? 0,
            units: num(t.units) ?? 0,
            revenue: String(t.revenue ?? "0"),
            customers: num(t.customers) ?? 0,
            products: num(t.products) ?? 0,
            bestMonth: best && str(best.month) ? { month: String(best.month), revenue: String(best.revenue ?? "0") } : null,
            topProducts: ranked(s.top_products, "product"),
            topCustomers: ranked(s.top_customers, "customer"),
          }
        : null,
  };
}

// Still on its way: the widget keeps asking.
export const isWorking = (status: ReportStatusName) => status === "building" || status === "awaiting_confirmation";

// Built: the report and its figures can be shown.
export const isBuilt = (status: ReportStatusName) => status === "awaiting_approval" || status === "published";

export type StageState = "done" | "now" | "next" | "stopped";
export interface Stage {
  label: string;
  state: StageState;
}

// The report's real stages, the Workflow's own steps (src/report-workflow.ts),
// and where this report is. The bar moves with them: counting, then each page
// of orders read, then saving. It never guesses from the time passed.
export function progressOf(view: ReportView): { fraction: number; stages: Stage[] } {
  const { status, pagesDone, pagesTotal } = view;
  const counted = pagesTotal !== null;
  const read = counted && pagesDone >= pagesTotal;
  const built = isBuilt(status);
  const stopped = !isWorking(status) && !built;

  const reading = counted ? `Read the orders (page ${Math.min(pagesDone, pagesTotal)} of ${pagesTotal})` : "Read the orders";
  const steps: { label: string; done: boolean }[] = [
    { label: "Count the orders", done: counted || built },
    ...(status === "awaiting_confirmation" ? [{ label: "Confirm the size", done: false }] : []),
    { label: reading, done: read || built },
    { label: "Add up and save the report", done: built },
  ];
  // The first step not done is the one happening now; on a stopped report it
  // is where it stopped.
  const now = steps.findIndex((s) => !s.done);
  const stages = steps.map((s, i): Stage => ({
    label: s.label,
    state: s.done ? "done" : i === now ? (stopped ? "stopped" : "now") : "next",
  }));

  let fraction: number;
  if (built) fraction = 1;
  else if (!counted) fraction = 0.05;
  else if (status === "awaiting_confirmation") fraction = 0.1;
  else fraction = 0.1 + 0.8 * (pagesTotal > 0 ? Math.min(pagesDone, pagesTotal) / pagesTotal : 1);
  return { fraction, stages };
}

// "2025-01 to 2025-12" -> "Jan 2025 to Dec 2025"; one month stays one.
export function periodText(period: Period | null): string {
  if (!period) return "";
  return period.from === period.to ? monthLabel(period.from) : `${monthLabel(period.from)} to ${monthLabel(period.to)}`;
}

// The line under the heading once the report has stopped or been built.
export function outcomeText(view: ReportView): string {
  switch (view.status) {
    case "awaiting_approval":
      return "Built. It waits for an admin of your company to approve it before everyone can see it.";
    case "published":
      return "Published: everyone in your company can see it.";
    case "cancelled":
      return view.error ?? "This report was cancelled. No orders were read.";
    case "building":
    case "awaiting_confirmation":
      return view.currentStep;
    default:
      return view.error ?? "This report stopped before it was built.";
  }
}

// "Revenue 1,234.50 (12%)" for a ranked row.
export const rankedText = (r: Ranked) => `${formatAmount(r.revenue)} (${r.share}%)`;

// How often to ask, and for how long. The task tells the client how often to
// poll (pollIntervalMs, 5 s); the widget asks no more often than that, and
// gives up after 10 minutes, when the user can still ask in the chat.
export const DEFAULT_POLL_MS = 5_000;
export const MIN_POLL_MS = 2_000;
export const GIVE_UP_AFTER_MS = 10 * 60 * 1000;
export const pollEvery = (pollMs: number | null) => Math.max(MIN_POLL_MS, pollMs ?? DEFAULT_POLL_MS);
