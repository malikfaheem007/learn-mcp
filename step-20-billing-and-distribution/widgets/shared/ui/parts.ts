// The Stockroom widget library: the plain, testable half. No React and no DOM,
// so the tests (test/unit/widget-parts.test.ts) run it in the Workers runtime.
// The React parts in this folder (KpiCard, DataTable, BarChart, FormPanel,
// ReportView) use these types and functions, so every part reads values and
// formats numbers the same way.
//
// The rule that keeps the parts composable: every part takes the same base
// props (PartProps) and gets its colours and fonts only from theme.css (the
// host's tokens). A widget is then just a few parts put together, and the
// step-19 dashboard can put any of them side by side.

import { formatAmount, formatCount } from "../format";

// The library's parts, by name. src/widgets.ts describes each one for the
// model (PARTS), and a test checks the two lists match.
export const PART_NAMES = ["kpi-card", "data-table", "bar-chart", "form-panel", "report-view"] as const;
export type PartName = (typeof PART_NAMES)[number];

// How a value is shown. Money comes from the database as a string (so no
// cents are lost); counts and percents are numbers; text (a customer, a date)
// is shown as it is.
export type ValueFormat = "money" | "count" | "percent" | "text";

// The props every part takes.
export interface PartProps {
  // The part's own heading, inside the widget (the widget has the main one).
  title?: string;
  // One muted line under the title: the period, a filter, "top 10 of 42".
  subtitle?: string;
  // A three-letter currency code (company settings), shown with money. Left
  // out, money is shown as a plain amount, as the tools always did.
  currency?: string | null;
}

const toNumber = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

// One value, as text, in the given format.
//   formatValue("1703715.5", "money")        -> "1,703,715.50"
//   formatValue("1703715.5", "money", "PKR") -> "PKR 1,703,715.50"
//   formatValue(1234, "count")               -> "1,234"
//   formatValue(12.5, "percent")             -> "12.5%"
//   formatValue("Quetta Grocers", "text")    -> "Quetta Grocers"
export function formatValue(value: string | number | null | undefined, format: ValueFormat, currency?: string | null): string {
  if (value === null || value === undefined || value === "") return "";
  if (format === "text") return String(value);
  if (format === "money") {
    const amount = formatAmount(value);
    return currency && /^[A-Z]{3}$/.test(currency) ? `${currency} ${amount}` : amount;
  }
  if (format === "percent") {
    return `${new Intl.NumberFormat("en", { maximumFractionDigits: 1 }).format(toNumber(value))}%`;
  }
  return formatCount(toNumber(value));
}

// ------------------------------------------------------------ KPI card

export type Direction = "up" | "down" | "flat";

export interface Change {
  // Percent change from the previous value; null when the previous value was
  // 0 (any growth from nothing is not a percent).
  percent: number | null;
  direction: Direction;
}

// The change from a previous period, for a KPI card's "▲ 12% vs Q2".
export function changeBetween(current: string | number, previous: string | number): Change {
  const now = toNumber(current);
  const before = toNumber(previous);
  const direction: Direction = now > before ? "up" : now < before ? "down" : "flat";
  if (before === 0) return { percent: null, direction };
  return { percent: Math.round(((now - before) / Math.abs(before)) * 1000) / 10, direction };
}

export interface Progress {
  fraction: number; // 0 to 1, for the bar
  percent: number; // can pass 100, for the text
}

// How far a value is towards a target, for a KPI card's progress bar.
export function progressTowards(value: string | number, target: string | number): Progress {
  const v = toNumber(value);
  const t = toNumber(target);
  if (!(t > 0)) return { fraction: 0, percent: 0 };
  const percent = Math.round((v / t) * 1000) / 10;
  return { fraction: Math.min(1, Math.max(0, v / t)), percent };
}

// ------------------------------------------------------------ bar chart

// One bar. A widget turns its tool's rows into points; the chart draws them.
export interface ChartPoint {
  key: string; // stable React key
  label: string; // "Mar 2026", "Basmati rice 5kg", "Quetta Grocers"
  detail?: string; // category or city, shown muted
  value: number; // what the bar's length is
  valueText: string | number; // what the label says, as the server sent it
  share?: number | null; // percent of the whole, shown after the value
  // A forecast, not a recorded figure: drawn hatched and labelled
  // "estimate", so nobody reads it as a sale that happened.
  estimate?: boolean;
}

// "columns": one column per point, left to right (a trend over months).
// "rows": one row per point, top to bottom (a ranking, biggest first).
export type ChartLayout = "columns" | "rows";

// The top of the value axis: the biggest bar rounded up to 1, 2, 2.5 or 5
// times a power of ten, so the gridlines fall on round numbers.
export function niceMax(value: number): number {
  if (!(value > 0)) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * power) return step * power;
  }
  return 10 * power;
}

// A bar's length as a share of the axis, 0 to 1.
export function barFraction(value: number, max: number): number {
  return max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
}

// 1703715 -> "1.7M", 25400 -> "25.4K": short labels for the axis.
export function compactAmount(value: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

// The axis top for a set of points (negative values count as 0: revenue
// can't be below nothing, and a refund-heavy month shouldn't break the axis).
export const axisMax = (points: ChartPoint[]): number => niceMax(Math.max(0, ...points.map((p) => p.value)));

// A column label short enough to fit: past 8 columns, "Mar 2026" -> "Mar".
export const columnLabel = (label: string, columns: number): string => (columns > 8 ? label.slice(0, 3) : label);

// ------------------------------------------------------------ data table

// "start" for text, "end" for numbers (so the digits line up).
export type Align = "start" | "end";

// ------------------------------------------------------------ report view

// The tone of a status badge. Every report, import or task state maps to one
// of these four, so they look the same wherever they appear.
export type Tone = "working" | "done" | "waiting" | "stopped";

export type StepState = "done" | "now" | "next" | "stopped";

export interface Step {
  label: string;
  state: StepState;
}

// The mark drawn in a step's circle.
export const STEP_MARK: Record<StepState, string> = { done: "✓", now: "•", next: "", stopped: "×" };
