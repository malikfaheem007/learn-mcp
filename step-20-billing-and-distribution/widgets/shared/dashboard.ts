import { monthLabel } from "./sales";
import type { Align, ChartPoint, Tone } from "./ui/parts";

// Plain functions for the step-19 widgets: read show_dashboard's,
// view_draft's and get_import_status's results, and turn them into the
// widget library's props. No React and no DOM (tested in
// test/unit/widget-dashboard.test.ts). A widget gets whatever the host hands
// it, so every reader checks the shape instead of trusting it; null means
// "not this tool's result".

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const MONTH = /^\d{4}-\d{2}$/;

// ------------------------------------------------------------ show_dashboard

export interface KpiView {
  kind: "kpi";
  key: string;
  label: string;
  value: string | number;
  format: "money" | "count";
  previous?: { value: string | number; label: string };
  target?: { value: string; label: string };
  note?: string;
}

export interface ChartView {
  kind: "chart";
  key: string;
  title: string;
  layout: "columns" | "rows";
  points: ChartPoint[];
  note: string | null;
}

export interface TableView {
  kind: "table";
  key: string;
  title: string;
  columns: { key: string; header: string; align: Align }[];
  rows: Record<string, string | number | null>[];
  note: string | null;
}

export interface DashboardView {
  title: string;
  period: string;
  previous: string;
  currency: string | null;
  kpis: KpiView[];
  // Charts and tables, in the order the model asked for them.
  blocks: (ChartView | TableView)[];
}

export function readDashboard(structured: unknown): DashboardView | null {
  if (!isRecord(structured) || !Array.isArray(structured.panels) || !isRecord(structured.period)) return null;
  const kpis: KpiView[] = [];
  const blocks: (ChartView | TableView)[] = [];
  structured.panels.filter(isRecord).forEach((p, i) => {
    const key = `${i}:${str(p.metric)}`;
    if (p.kind === "kpi") {
      const prev = isRecord(p.previous) ? { value: p.previous.value as string | number, label: str(p.previous.label) } : undefined;
      const target = isRecord(p.target) ? { value: str(p.target.value), label: str(p.target.label) } : undefined;
      kpis.push({
        kind: "kpi",
        key,
        label: str(p.label),
        value: typeof p.value === "number" ? p.value : str(p.value),
        format: p.format === "count" ? "count" : "money",
        previous: prev,
        target,
        note: strOrNull(p.note) ?? undefined,
      });
    } else if (p.kind === "chart" && Array.isArray(p.points)) {
      blocks.push({
        kind: "chart",
        key,
        title: str(p.title),
        layout: p.layout === "rows" ? "rows" : "columns",
        points: p.points.filter(isRecord).map((pt, j) => ({
          key: `${j}:${str(pt.label)}`,
          // Months come as YYYY-MM; the chart shows "Mar 2026".
          label: MONTH.test(str(pt.label)) ? monthLabel(str(pt.label)) : str(pt.label),
          detail: pt.estimate === true ? undefined : (strOrNull(pt.detail) ?? undefined),
          value: num(pt.value),
          valueText: str(pt.value),
          share: typeof pt.share === "number" ? pt.share : null,
          estimate: pt.estimate === true,
        })),
        note: strOrNull(p.note),
      });
    } else if (p.kind === "table" && Array.isArray(p.columns) && Array.isArray(p.rows)) {
      blocks.push({
        kind: "table",
        key,
        title: str(p.title),
        columns: p.columns.filter(isRecord).map((c) => ({ key: str(c.key), header: str(c.header), align: c.align === "end" ? "end" : "start" })),
        rows: p.rows.filter(isRecord).map((r) => {
          const out: Record<string, string | number | null> = {};
          for (const [k, v] of Object.entries(r)) out[k] = typeof v === "number" || typeof v === "string" ? v : null;
          return out;
        }),
        note: strOrNull(p.note),
      });
    }
  });
  const period = structured.period;
  const previous = isRecord(structured.previous) ? structured.previous : {};
  return {
    title: str(structured.title),
    period: str(period.label),
    previous: str(previous.label),
    currency: strOrNull(structured.currency),
    kpis,
    blocks,
  };
}

// Which table columns hold money, so they are formatted as amounts.
export const MONEY_COLUMNS = new Set(["order_total", "revenue", "sold_at", "list_price_now"]);

// ------------------------------------------------------------ view_draft

export interface DraftLineView {
  key: string;
  product: string;
  quantity: number;
  listPrice: string | null;
  lineTotal: string | null;
}

export interface DraftView {
  customer: string | null;
  city: string | null;
  orderDate: string | null;
  lines: DraftLineView[];
  estimatedTotal: string | null;
  problems: string[];
  empty: boolean;
}

export function readDraft(structured: unknown): DraftView | null {
  if (!isRecord(structured) || !Array.isArray(structured.lines) || !Array.isArray(structured.problems)) return null;
  const lines = structured.lines.filter(isRecord).map((l, i) => ({
    key: `${i}:${str(l.product_id)}`,
    product: strOrNull(l.product) ?? `Product ${str(l.product_id)} (no longer in your company)`,
    quantity: num(l.quantity),
    listPrice: strOrNull(l.list_price),
    lineTotal: strOrNull(l.line_total),
  }));
  const customer = strOrNull(structured.customer);
  return {
    customer:
      customer ??
      (structured.customer_id === null || structured.customer_id === undefined ? null : `Customer ${str(structured.customer_id)} (not found)`),
    city: strOrNull(structured.city),
    orderDate: strOrNull(structured.order_date),
    lines,
    estimatedTotal: strOrNull(structured.estimated_total),
    problems: structured.problems.filter((p): p is string => typeof p === "string"),
    empty: lines.length === 0 && structured.customer_id === null,
  };
}

// ------------------------------------------------------------ get_import_status

export interface ImportView {
  importId: string;
  status: "in_progress" | "finished" | "refused" | "failed";
  total: number;
  saved: number;
  failed: number;
  remaining: number;
  stalled: boolean;
  stoppedBecause: string | null;
  failures: { key: string; reason: string; rows: number; rowNumbers: string }[];
  otherFailedRows: number;
}

const IMPORT_STATUSES = ["in_progress", "finished", "refused", "failed"] as const;

export function readImport(structured: unknown): ImportView | null {
  if (!isRecord(structured) || typeof structured.import_id !== "string") return null;
  const status = IMPORT_STATUSES.find((s) => s === structured.status);
  if (!status) return null;
  return {
    importId: structured.import_id,
    status,
    total: num(structured.total_rows),
    saved: num(structured.saved),
    failed: num(structured.failed),
    remaining: num(structured.remaining),
    stalled: structured.stalled === true,
    stoppedBecause: strOrNull(structured.stopped_because),
    failures: (Array.isArray(structured.failures) ? structured.failures : []).filter(isRecord).map((f, i) => {
      const numbers = Array.isArray(f.row_numbers) ? f.row_numbers.map(num) : [];
      const more = num(f.rows) - numbers.length;
      return { key: `${i}`, reason: str(f.reason), rows: num(f.rows), rowNumbers: `${numbers.join(", ")}${more > 0 ? ` and ${more} more` : ""}` };
    }),
    otherFailedRows: num(structured.other_failed_rows),
  };
}

// How the import looks on the status screen: its tone, its badge, how much
// is done (saved or failed, out of the file's rows) and one line of what is
// happening.
export function importProgress(v: ImportView): { tone: Tone; badge: string; fraction: number; outcome: string } {
  const fraction = v.total > 0 ? (v.saved + v.failed) / v.total : 0;
  if (v.status === "finished") {
    return {
      tone: v.failed > 0 ? "waiting" : "done",
      badge: v.failed > 0 ? "Finished with failed rows" : "Finished",
      fraction: 1,
      outcome: `${v.saved} of ${v.total} saved, ${v.failed} failed.`,
    };
  }
  if (v.status !== "in_progress") {
    return { tone: "stopped", badge: "Stopped", fraction, outcome: v.stoppedBecause ?? "The import was stopped." };
  }
  if (v.stalled) {
    return {
      tone: "stopped",
      badge: "Stuck",
      fraction,
      outcome: "Nothing has happened for over an hour. Sending the same file again continues it and saves no order twice.",
    };
  }
  return { tone: "working", badge: "Importing", fraction, outcome: `${v.saved + v.failed} of ${v.total} rows done, ${v.remaining} still to do.` };
}
