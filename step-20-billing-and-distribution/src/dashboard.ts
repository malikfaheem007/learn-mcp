import { z } from "zod";
import type { Db } from "./db";
import { listOrders } from "./orders";
import { readPlaybook } from "./playbook";
import { plainRow, runQuestion, SALES, type Cell, type QuestionName, type Row } from "./questions";
import { firstDay, lastDay, Month, monthCount, monthsOf, type Period } from "./sales-report";
import { salesSummary, type GroupBy } from "./sales-summary";
import { readSettings } from "./settings";

// The intent-driven dashboard (step 19): show_dashboard's panels. The model
// picks up to six panels from a fixed list of metrics (book lesson 20.10,
// "approved parts"); this file fills each one with the signed-in company's
// own data. The model never writes SQL, HTML or a chart: it names metrics and
// a period, and every figure comes from the same SQL the other sales tools
// use (src/questions.ts, src/sales-summary.ts, src/orders.ts), so the
// dashboard and those tools always agree.
//
// Everything here takes the company from the caller (src/dashboard-tools.ts
// passes ctx.orgId), never from the model, and runs inside one forTenant
// transaction, under row-level security.

// ---------------------------------------------------------------- metrics

// The forecast: how many recorded months it fits the line to, the fewest it
// needs, and how many months ahead it estimates.
export const FORECAST_HISTORY = 6;
export const FORECAST_MIN_HISTORY = 3;
export const FORECAST_HORIZON = 3;

// Each metric has one kind of panel, so a panel can't be asked for in a shape
// that makes no sense (a forecast as a KPI card). The kind is the widget
// library part that shows it (widgets/shared/ui/).
export const METRICS = {
  // KPI cards: one headline figure, with the previous period and a target.
  revenue: { kind: "kpi", about: "Revenue for the period, with the change from the period before." },
  orders: { kind: "kpi", about: "Number of orders, with the change from the period before." },
  units: { kind: "kpi", about: "Units sold, with the change from the period before." },
  avg_order_value: { kind: "kpi", about: "Average order value, with the change from the period before." },
  target_progress: { kind: "kpi", about: "Revenue against the company playbook's monthly target (times the months in the period)." },
  // Bar charts: a trend (columns) or a ranking (rows).
  sales_by_month: { kind: "chart", about: "Revenue month by month across the period (a trend)." },
  top_products: { kind: "chart", about: "The products with the most revenue in the period (a ranking)." },
  top_customers: { kind: "chart", about: "The customers who spent the most in the period (a ranking)." },
  revenue_by_city: { kind: "chart", about: "Revenue by the customers' city (a ranking)." },
  revenue_by_category: { kind: "chart", about: "Revenue by product category, with each one's share (a ranking)." },
  forecast: {
    kind: "chart",
    about: `Recorded revenue for the last months up to the period's end, then an estimate for the next ${FORECAST_HORIZON} months from a straight trend line. Labelled as an estimate.`,
  },
  // Tables: rows of records.
  largest_orders: { kind: "table", about: "The biggest single orders in the period." },
  slow_products: { kind: "table", about: "The products that sold the fewest units in the period, including any that didn't sell." },
  lapsed_customers: { kind: "table", about: "Customers whose last order was longest ago (who has stopped buying)." },
  price_changes: { kind: "table", about: "Products sold at more than one price in the period." },
  recent_orders: { kind: "table", about: "The newest orders in the period." },
} as const satisfies Record<string, { kind: PanelKind; about: string }>;

export type PanelKind = "kpi" | "chart" | "table";
export type Metric = keyof typeof METRICS;
export const METRIC_NAMES = Object.keys(METRICS) as [Metric, ...Metric[]];

// The most panels on one dashboard, and the most rows or bars in a ranking
// or table: enough to answer a question, small enough for a chat and for the
// model's context.
export const MAX_PANELS = 6;
export const MAX_PANEL_ROWS = 10;

// ---------------------------------------------------------------- input

export const DashboardPeriod = z
  .strictObject({
    from: Month.describe("First month of the period, YYYY-MM."),
    to: Month.describe("Last month of the period, YYYY-MM. Use the same month as from for one month."),
  })
  .refine((p) => p.from <= p.to, "from must not be after to")
  .refine((p) => monthCount(p) <= 24, "a dashboard covers at most 24 months");

export const DashboardInput = z.strictObject({
  title: z.string().trim().min(1).max(80).describe("A short heading for the dashboard, in the user's words, such as 'Q3 2026 at a glance'."),
  period: DashboardPeriod,
  panels: z
    .array(z.strictObject({ metric: z.enum(METRIC_NAMES) }))
    .min(1)
    .max(MAX_PANELS)
    .refine((panels) => new Set(panels.map((p) => p.metric)).size === panels.length, "Each metric can appear only once.")
    .describe(`1 to ${MAX_PANELS} panels, in the order to show them. KPI cards are shown together at the top.`),
});
export type DashboardInput = z.infer<typeof DashboardInput>;

// ---------------------------------------------------------------- output

export type ValueFormat = "money" | "count";

export interface KpiPanel {
  kind: "kpi";
  metric: Metric;
  label: string;
  value: string | number;
  format: ValueFormat;
  previous: { value: string | number; label: string } | null;
  target: { value: string; label: string } | null;
  note: string | null;
  summary: string;
}

export interface ChartPoint {
  label: string;
  detail: string | null;
  value: string; // revenue, exact, as the database sent it
  share: number | null;
  estimate: boolean;
}

export interface ChartPanel {
  kind: "chart";
  metric: Metric;
  title: string;
  layout: "columns" | "rows";
  points: ChartPoint[];
  note: string | null;
  summary: string;
}

export interface TableColumn {
  key: string;
  header: string;
  align: "start" | "end";
}

export interface TablePanel {
  kind: "table";
  metric: Metric;
  title: string;
  columns: TableColumn[];
  rows: Row[];
  note: string | null;
  summary: string;
}

export type Panel = KpiPanel | ChartPanel | TablePanel;

export interface Dashboard {
  title: string;
  period: { from: string; to: string; label: string };
  previous: { from: string; to: string; label: string };
  currency: string | null;
  panels: Panel[];
}

// ---------------------------------------------------------------- months

const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const fromIndex = (n: number) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;

// "2026-11" moved by n months.
export const shiftMonth = (month: string, n: number): string => fromIndex(index(month) + n);

// The same number of months straight before the period: Jul-Sep for Oct-Dec.
export function previousPeriod(p: Period): Period {
  const months = monthCount(p);
  return { from: shiftMonth(p.from, -months), to: shiftMonth(p.from, -1) };
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthName = (month: string) => `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

// "Nov 2026" for one month, "Jul 2026 to Sep 2026" for more.
export const periodText = (p: Period): string => (p.from === p.to ? monthName(p.from) : `${monthName(p.from)} to ${monthName(p.to)}`);

// ---------------------------------------------------------------- forecast

export interface Forecast {
  // One estimate per month ahead, never below zero.
  estimates: { month: string; revenue: number }[];
  // Revenue change per month along the line.
  slope: number;
}

// A straight trend line through the recorded months (least squares), carried
// forward `horizon` months. Deliberately simple, so anyone can check it with
// a calculator: it says where the recent trend leads, not what will happen.
// null when there are fewer than FORECAST_MIN_HISTORY months to fit.
export function linearForecast(history: { month: string; revenue: number }[], horizon = FORECAST_HORIZON): Forecast | null {
  const n = history.length;
  if (n < FORECAST_MIN_HISTORY) return null;
  const xs = history.map((_, i) => i);
  const ys = history.map((h) => h.revenue);
  const meanX = xs.reduce((a, b) => a + b, 0) / n;
  const meanY = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i]! - meanX) * (ys[i]! - meanY);
    den += (xs[i]! - meanX) ** 2;
  }
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  const last = history[n - 1]!.month;
  const estimates = Array.from({ length: horizon }, (_, k) => ({
    month: shiftMonth(last, k + 1),
    // Revenue can't go below nothing; to the cent, like every other amount.
    revenue: Math.max(0, Math.round((intercept + slope * (n + k)) * 100) / 100),
  }));
  return { estimates, slope: Math.round(slope * 100) / 100 };
}

// The months to fit: the FORECAST_HISTORY months up to `to`, with a month
// that had no sales counted as 0, but starting at the company's first month
// with sales, so the months before it had any orders don't drag the line down.
export function forecastHistory(to: string, byMonth: Map<string, number>): { month: string; revenue: number }[] {
  const months = monthsOf({ from: shiftMonth(to, -(FORECAST_HISTORY - 1)), to });
  const first = months.findIndex((m) => (byMonth.get(m) ?? 0) !== 0);
  return first < 0 ? [] : months.slice(first).map((month) => ({ month, revenue: byMonth.get(month) ?? 0 }));
}

const money = (n: number) => n.toFixed(2);

// ---------------------------------------------------------------- filling the panels

type Totals = { orders: number; units: number; revenue: string; avg_order_value: string };

// The period's headline figures, from the same SALES CTE as every sales tool.
async function totalsFor(db: Db, orgId: string, p: Period): Promise<Totals> {
  const { rows } = await db.query<Totals>(
    `WITH ${SALES},
     per_order AS (SELECT order_id, sum(line_total) AS order_total FROM sales GROUP BY order_id)
     SELECT (SELECT count(*) FROM per_order)::int AS orders,
            (SELECT coalesce(sum(quantity), 0) FROM sales)::int AS units,
            (SELECT coalesce(sum(order_total), 0) FROM per_order)::numeric(14,2)::text AS revenue,
            (SELECT coalesce(round(avg(order_total), 2), 0) FROM per_order)::numeric(14,2)::text AS avg_order_value`,
    [orgId, firstDay(p), lastDay(p)],
  );
  return rows[0] ?? { orders: 0, units: 0, revenue: "0.00", avg_order_value: "0.00" };
}

const KPI_LABEL: Record<"revenue" | "orders" | "units" | "avg_order_value", string> = {
  revenue: "Revenue",
  orders: "Orders",
  units: "Units",
  avg_order_value: "Average order value",
};

// Text for a percent change, or "" when there was nothing before.
function changeText(now: number, before: number): string {
  if (before === 0) return now === 0 ? "no change" : "up from nothing";
  const pct = Math.round(((now - before) / Math.abs(before)) * 1000) / 10;
  return pct === 0 ? "no change" : `${pct > 0 ? "up" : "down"} ${Math.abs(pct)}%`;
}

const chartTitle: Partial<Record<Metric, string>> = {
  sales_by_month: "Sales by month",
  top_products: "Top products",
  top_customers: "Top customers",
  revenue_by_city: "Revenue by city",
  revenue_by_category: "Revenue by category",
  forecast: "Revenue forecast (estimate)",
};

async function rankingPoints(db: Db, orgId: string, groupBy: GroupBy, p: Period): Promise<ChartPoint[]> {
  const summary = await salesSummary(db, orgId, groupBy, { from: firstDay(p), to: lastDay(p) }, groupBy === "month" ? 24 : MAX_PANEL_ROWS);
  return summary.rows.map((r) => ({
    label: groupBy === "month" ? String(r.month) : String((groupBy === "product" ? r.product : r.customer) ?? ""),
    detail: groupBy === "product" ? String(r.category ?? "") || null : groupBy === "customer" ? String(r.city ?? "") || null : null,
    value: String(r.revenue ?? "0"),
    share: r.share_percent === null || r.share_percent === undefined ? null : Number(r.share_percent),
    estimate: false,
  }));
}

function rankingSummary(title: string, points: ChartPoint[]): string {
  if (points.length === 0) return `${title}: no sales in the period.`;
  const top = points.slice(0, 3).map((p) => `${p.label} ${p.value}${p.share !== null ? ` (${p.share}%)` : ""}`);
  return `${title}: ${top.join("; ")}${points.length > 3 ? `; and ${points.length - 3} more` : ""}.`;
}

// The table metrics: which question answers each, and its columns.
const TABLES: Record<
  "largest_orders" | "slow_products" | "lapsed_customers" | "price_changes",
  { question: QuestionName; title: string; columns: TableColumn[] }
> = {
  largest_orders: {
    question: "largest_orders",
    title: "Largest orders",
    columns: [
      { key: "order_no", header: "Order", align: "start" },
      { key: "order_date", header: "Date", align: "start" },
      { key: "customer", header: "Customer", align: "start" },
      { key: "units", header: "Units", align: "end" },
      { key: "order_total", header: "Total", align: "end" },
    ],
  },
  slow_products: {
    question: "slow_products",
    title: "Slowest products",
    columns: [
      { key: "product", header: "Product", align: "start" },
      { key: "category", header: "Category", align: "start" },
      { key: "units_sold", header: "Units", align: "end" },
      { key: "revenue", header: "Revenue", align: "end" },
      { key: "last_sold", header: "Last sold", align: "start" },
    ],
  },
  lapsed_customers: {
    question: "lapsed_customers",
    title: "Customers who stopped buying",
    columns: [
      { key: "customer", header: "Customer", align: "start" },
      { key: "city", header: "City", align: "start" },
      { key: "last_order_date", header: "Last order", align: "start" },
      { key: "days_since_last_order", header: "Days since", align: "end" },
    ],
  },
  price_changes: {
    question: "price_changes",
    title: "Price changes",
    columns: [
      { key: "product", header: "Product", align: "start" },
      { key: "sold_at", header: "Sold at", align: "end" },
      { key: "first_sold", header: "First sold", align: "start" },
      { key: "last_sold", header: "Last sold", align: "start" },
      { key: "list_price_now", header: "List price now", align: "end" },
    ],
  },
};

// Keeps only the columns the table shows, so the result stays small.
const pick = (row: Row, columns: TableColumn[]): Row => Object.fromEntries(columns.map((c) => [c.key, (row[c.key] ?? null) as Cell]));

// Fills every panel the model asked for. The caller runs it inside forTenant
// for the signed-in company (orgId and userId come from the verified token).
export async function buildDashboard(db: Db, orgId: string, userId: string, input: DashboardInput): Promise<Dashboard> {
  const period: Period = input.period;
  const before = previousPeriod(period);
  const settings = await readSettings(db, orgId);
  const needsTotals = input.panels.some((p) => METRICS[p.metric].kind === "kpi");
  const now = needsTotals ? await totalsFor(db, orgId, period) : null;
  const then = needsTotals ? await totalsFor(db, orgId, before) : null;
  const beforeLabel = periodText(before);

  const panels: Panel[] = [];
  for (const { metric } of input.panels) {
    switch (metric) {
      case "revenue":
      case "orders":
      case "units":
      case "avg_order_value": {
        const format: ValueFormat = metric === "orders" || metric === "units" ? "count" : "money";
        const value = now![metric];
        const previous = then![metric];
        panels.push({
          kind: "kpi",
          metric,
          label: KPI_LABEL[metric],
          value,
          format,
          previous: { value: previous, label: beforeLabel },
          target: null,
          note: null,
          summary: `${KPI_LABEL[metric]}: ${value} (${changeText(Number(value), Number(previous))} from ${previous} in ${beforeLabel}).`,
        });
        break;
      }
      case "target_progress": {
        const playbook = await readPlaybook(db, orgId);
        const monthly = playbook?.monthly_target ?? null;
        const months = monthCount(period);
        const target = monthly === null ? null : money(monthly * months);
        const revenue = now!.revenue;
        const pct = target && Number(target) > 0 ? Math.round((Number(revenue) / Number(target)) * 1000) / 10 : null;
        panels.push({
          kind: "kpi",
          metric,
          label: "Revenue against target",
          value: revenue,
          format: "money",
          previous: null,
          target: target === null ? null : { value: target, label: months === 1 ? "the monthly target" : `the target for ${months} months` },
          note: target === null ? "The company playbook has no monthly target. An admin can set one with update_company_playbook." : null,
          summary:
            target === null
              ? `Revenue against target: no monthly target is set in the company playbook; revenue was ${revenue}.`
              : `Revenue against target: ${revenue} of ${target} (${pct}%), ${Number(revenue) >= Number(target) ? "on or above" : "below"} target.`,
        });
        break;
      }
      case "sales_by_month":
      case "top_products":
      case "top_customers": {
        const groupBy: GroupBy = metric === "sales_by_month" ? "month" : metric === "top_products" ? "product" : "customer";
        const points = await rankingPoints(db, orgId, groupBy, period);
        const title = chartTitle[metric]!;
        panels.push({
          kind: "chart",
          metric,
          title,
          layout: groupBy === "month" ? "columns" : "rows",
          points,
          note: null,
          summary: rankingSummary(title, points),
        });
        break;
      }
      case "revenue_by_city":
      case "revenue_by_category": {
        const question: QuestionName = metric;
        const { rows } = await runQuestion(db, orgId, question, { from: firstDay(period), to: lastDay(period) }, MAX_PANEL_ROWS);
        const points: ChartPoint[] = rows.slice(0, MAX_PANEL_ROWS).map((r) => ({
          label: String((metric === "revenue_by_city" ? r.city : r.category) ?? ""),
          detail: metric === "revenue_by_city" ? `${r.customers} customer(s)` : null,
          value: String(r.revenue ?? "0"),
          share: r.share_percent === null || r.share_percent === undefined ? null : Number(r.share_percent),
          estimate: false,
        }));
        const title = chartTitle[metric]!;
        const note = rows.length > MAX_PANEL_ROWS ? `The top ${MAX_PANEL_ROWS} of ${rows.length}.` : null;
        panels.push({ kind: "chart", metric, title, layout: "rows", points, note, summary: rankingSummary(title, points) });
        break;
      }
      case "forecast": {
        // The recorded months up to the period's end, whatever the period's
        // own length, so a one-month dashboard still gets a trend to fit.
        const window: Period = { from: shiftMonth(period.to, -(FORECAST_HISTORY - 1)), to: period.to };
        const byMonth = new Map((await rankingPoints(db, orgId, "month", window)).map((p) => [p.label, Number(p.value)]));
        const history = forecastHistory(period.to, byMonth);
        const forecast = linearForecast(history);
        const title = chartTitle.forecast!;
        if (!forecast) {
          panels.push({
            kind: "chart",
            metric,
            title,
            layout: "columns",
            points: history.map((h) => ({ label: h.month, detail: null, value: money(h.revenue), share: null, estimate: false })),
            note: `Not enough history to forecast: it needs sales in at least ${FORECAST_MIN_HISTORY} months up to ${monthName(period.to)}.`,
            summary: `Revenue forecast: not enough history (fewer than ${FORECAST_MIN_HISTORY} months with sales up to ${monthName(period.to)}), so no estimate.`,
          });
          break;
        }
        const points: ChartPoint[] = [
          ...history.map((h) => ({ label: h.month, detail: null, value: money(h.revenue), share: null, estimate: false })),
          ...forecast.estimates.map((e) => ({ label: e.month, detail: "estimate", value: money(e.revenue), share: null, estimate: true })),
        ];
        const method = `A straight trend line (least squares) through the ${history.length} recorded months up to ${monthName(period.to)}, carried forward ${FORECAST_HORIZON} months. An estimate, not a prediction: it assumes the recent trend continues.`;
        panels.push({
          kind: "chart",
          metric,
          title,
          layout: "columns",
          points,
          note: method,
          summary: `Revenue forecast (estimate, trend of ${forecast.slope >= 0 ? "+" : ""}${money(forecast.slope)} a month): ${forecast.estimates.map((e) => `${e.month} about ${money(e.revenue)}`).join(", ")}. ${method}`,
        });
        break;
      }
      case "recent_orders": {
        const page = await listOrders(
          db,
          orgId,
          { from: firstDay(period), to: lastDay(period), customer_id: null, product_id: null },
          MAX_PANEL_ROWS,
          undefined,
          userId,
        );
        const columns: TableColumn[] = [
          { key: "order_no", header: "Order", align: "start" },
          { key: "order_date", header: "Date", align: "start" },
          { key: "customer", header: "Customer", align: "start" },
          { key: "units", header: "Units", align: "end" },
          { key: "order_total", header: "Total", align: "end" },
        ];
        const rows = page.orders.map((o) => pick(plainRow({ ...o }), columns));
        const total = page.total_matching ?? rows.length;
        panels.push({
          kind: "table",
          metric,
          title: "Newest orders",
          columns,
          rows,
          note: total > rows.length ? `The newest ${rows.length} of ${total}; list_orders shows them all.` : null,
          summary:
            rows.length === 0
              ? "Newest orders: none in the period."
              : `Newest orders: ${total} in the period; the newest is ${rows[0]!.order_no} (${rows[0]!.order_total}).`,
        });
        break;
      }
      case "largest_orders":
      case "slow_products":
      case "lapsed_customers":
      case "price_changes": {
        const spec = TABLES[metric];
        const result = await runQuestion(db, orgId, spec.question, { from: firstDay(period), to: lastDay(period) }, MAX_PANEL_ROWS);
        const rows = result.rows.slice(0, MAX_PANEL_ROWS).map((r) => pick(r, spec.columns));
        const first = spec.columns[0]!.key;
        panels.push({
          kind: "table",
          metric,
          title: spec.title,
          columns: spec.columns,
          rows,
          note: result.rows.length > MAX_PANEL_ROWS ? `The first ${MAX_PANEL_ROWS} of ${result.rows.length}.` : null,
          summary:
            rows.length === 0
              ? `${spec.title}: none in the period.`
              : `${spec.title}: ${rows
                  .slice(0, 3)
                  .map((r) => String(r[first]))
                  .join(", ")}${rows.length > 3 ? ` and ${rows.length - 3} more` : ""}.`,
        });
        break;
      }
    }
  }

  return {
    title: input.title,
    period: { ...period, label: periodText(period) },
    previous: { ...before, label: beforeLabel },
    currency: settings?.currency ?? null,
    panels,
  };
}
