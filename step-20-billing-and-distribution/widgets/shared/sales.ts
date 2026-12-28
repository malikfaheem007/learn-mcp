import { MONTHS } from "./format";
import type { ChartPoint } from "./ui/parts";

// Plain functions for the SalesChart widget: read get_sales_summary's result
// and work out the bars. No React and no DOM (tested in
// test/widget-sales.test.ts).

export type GroupBy = "month" | "product" | "customer";

export interface Bar {
  key: string; // stable React key
  label: string; // "Mar 2026", "Basmati rice 5kg", "Quetta Grocers"
  detail: string; // category or city, "" for months
  revenue: number;
  revenueText: string; // as the server sent it, e.g. "125400.00"
  orders: number;
  units: number;
  share: number | null; // percent of the period's revenue
}

export interface SalesChartData {
  groupBy: GroupBy;
  from: string | null;
  to: string | null;
  bars: Bar[];
  totals: { orders: number; units: number; revenue: string; groups: number };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const toNumber = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

// "2026-03" -> "Mar 2026".
export function monthLabel(month: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  const name = match ? MONTHS[Number(match[2]) - 1] : undefined;
  return match && name ? `${name} ${match[1]}` : month;
}

// Reads get_sales_summary's structuredContent; null if it isn't one.
export function readSalesSummary(structured: unknown): SalesChartData | null {
  if (!isRecord(structured) || !Array.isArray(structured.rows) || !isRecord(structured.totals)) return null;
  const groupBy = structured.group_by;
  if (groupBy !== "month" && groupBy !== "product" && groupBy !== "customer") return null;
  const period = isRecord(structured.period) ? structured.period : {};
  const bars = structured.rows.filter(isRecord).map((row, i): Bar => {
    const label = groupBy === "month" ? monthLabel(String(row.month ?? "")) : String((groupBy === "product" ? row.product : row.customer) ?? "");
    return {
      key: `${i}:${String(row.month ?? row.product_id ?? row.customer_id ?? label)}`,
      label,
      detail: groupBy === "product" ? String(row.category ?? "") : groupBy === "customer" ? String(row.city ?? "") : "",
      revenue: toNumber(row.revenue),
      revenueText: String(row.revenue ?? "0"),
      orders: toNumber(row.orders),
      units: toNumber(row.units),
      share: row.share_percent === null || row.share_percent === undefined ? null : toNumber(row.share_percent),
    };
  });
  const t = structured.totals;
  return {
    groupBy,
    from: typeof period.from === "string" ? period.from : null,
    to: typeof period.to === "string" ? period.to : null,
    bars,
    totals: { orders: toNumber(t.orders), units: toNumber(t.units), revenue: String(t.revenue ?? "0"), groups: toNumber(t.groups) },
  };
}

// The axis helpers moved into the widget library (step 19), where every chart
// uses them; they are re-exported here so older imports keep working.
export { barFraction, compactAmount, niceMax } from "./ui/parts";

// The bars as the library's BarChart draws them.
export function chartPoints(data: SalesChartData): ChartPoint[] {
  return data.bars.map((bar) => ({
    key: bar.key,
    label: bar.label,
    detail: bar.detail || undefined,
    value: bar.revenue,
    valueText: bar.revenueText,
    share: bar.share,
  }));
}
