import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { buildDashboard, DashboardInput, FORECAST_HORIZON, MAX_PANEL_ROWS, MAX_PANELS, METRIC_NAMES, METRICS, type Dashboard } from "./dashboard";
import { forTenant } from "./db";
import { monthCount } from "./sales-report";
import type { TenantContext } from "./tenant";
import { AMOUNTS_RULE, DATA_NOTE, logFailure, SCREEN_ROWS_RULE, toolError } from "./tool-result";
import { WIDGETS } from "./widgets";

// show_dashboard (step 19): the intent-driven sales dashboard. The model reads
// what the user wants ("how did last quarter go?", "are we on track?") and
// picks the panels that answer it from a fixed list; src/dashboard.ts fills
// them with the signed-in company's data, and the Dashboard widget draws them
// with the widget library's parts. Read-only: it runs only SQL written in
// this project, inside forTenant for ctx.orgId, and takes no company or user
// ID (the input is a strictObject, so an org_id the model adds is refused).

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const metricList = METRIC_NAMES.map((name) => `- ${name} (${METRICS[name].kind}): ${METRICS[name].about}`).join("\n");

const Cell = z.union([z.string(), z.number(), z.null()]);
const Range = z.object({ from: z.string(), to: z.string(), label: z.string() });

const Panel = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("kpi"),
    metric: z.enum(METRIC_NAMES),
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    format: z.enum(["money", "count"]),
    previous: z.object({ value: z.union([z.string(), z.number()]), label: z.string() }).nullable(),
    target: z.object({ value: z.string(), label: z.string() }).nullable(),
    note: z.string().nullable(),
    summary: z.string().describe("The panel in one line of text."),
  }),
  z.object({
    kind: z.literal("chart"),
    metric: z.enum(METRIC_NAMES),
    title: z.string(),
    layout: z.enum(["columns", "rows"]),
    points: z.array(
      z.object({
        label: z.string(),
        detail: z.string().nullable(),
        value: z.string(),
        share: z.number().nullable(),
        estimate: z.boolean().describe("True for a forecast month: an estimate, not a recorded sale."),
      }),
    ),
    note: z.string().nullable(),
    summary: z.string(),
  }),
  z.object({
    kind: z.literal("table"),
    metric: z.enum(METRIC_NAMES),
    title: z.string(),
    columns: z.array(z.object({ key: z.string(), header: z.string(), align: z.enum(["start", "end"]) })),
    rows: z.array(z.record(z.string(), Cell)),
    note: z.string().nullable(),
    summary: z.string(),
  }),
]);

// The dashboard as text, for every client: the period, then each panel's
// one-line summary. A client that shows no widget still gets the answer.
export function describeDashboard(d: Dashboard): string {
  const lines = d.panels.map((p) => `- ${p.summary}`);
  const names = d.panels.some((p) => p.kind === "table" || (p.kind === "chart" && p.metric !== "sales_by_month" && p.metric !== "forecast"));
  return `${d.title}: ${d.period.label} (compared with ${d.previous.label} where shown).\n${lines.join("\n")}${names ? `\n\n${DATA_NOTE}` : ""}`;
}

// One log line per dashboard shown, so the dashboard evals (evals/dashboard-intents.json)
// can be scored from Workers Logs instead of screenshots. It holds the metric
// names only: names from the server's own fixed list, like the tool name in the
// audit line. Never the title, the dates, a figure or a name from the data.
export function logDashboard(ctx: Pick<TenantContext, "orgId" | "requestId">, d: Pick<Dashboard, "panels">, months: number): void {
  console.log(JSON.stringify({ event: "dashboard.shown", org: ctx.orgId, request: ctx.requestId, metrics: d.panels.map((p) => p.metric), months }));
}

export function registerDashboardTools(server: McpServer, ctx: TenantContext): void {
  registerAppTool(
    server,
    "show_dashboard",
    {
      title: "Sales dashboard",
      description:
        `Shows a sales dashboard in the chat: up to ${MAX_PANELS} panels for one period, chosen to answer what the user asked. KPI cards (headline figures with the change from the period before, or revenue against the company's monthly target), bar charts (a monthly trend, rankings of products, customers, cities or categories, a revenue forecast) and tables (largest orders, slowest products, customers who stopped buying, price changes, newest orders). ` +
        `Use it when the user wants several figures together or a figure no other screen shows: "how did last quarter go?", "give me a dashboard for November", "are we on track for this month's target?", "show next quarter's forecast", "sales by city and by category", "who are our best customers and who stopped buying?". Pick only the panels the question needs, in the order that answers it; months are YYYY-MM and the comparison is always the same number of months just before. ` +
        `The forecast is an estimate from a straight trend line over the last months up to the period's end, ${FORECAST_HORIZON} months ahead; always call it an estimate. Rankings and tables show at most ${MAX_PANEL_ROWS} rows. ` +
        `For one breakdown on its own (a trend by month, or a ranking of products or customers) get_sales_summary is enough; to page through orders use list_orders (a table); a long multi-month report for sharing is generate_sales_report. It changes nothing. ${SCREEN_ROWS_RULE} ${AMOUNTS_RULE}`,
      inputSchema: DashboardInput.extend({
        panels: DashboardInput.shape.panels.describe(
          `1 to ${MAX_PANELS} panels, each a metric, in the order to show them (KPI cards are drawn together at the top). The metrics:\n${metricList}`,
        ),
      }),
      outputSchema: z.object({
        title: z.string(),
        period: Range,
        previous: Range.describe("The same number of months just before the period: what KPI cards compare with."),
        currency: z.string().nullable().describe("The company's currency from its settings, or null if it has none."),
        panels: z.array(Panel),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.dashboard.uri } },
    },
    async (input) => {
      try {
        const dashboard = await forTenant(ctx, (db) => buildDashboard(db, ctx.orgId, ctx.userId, input));
        logDashboard(ctx, dashboard, monthCount(input.period));
        return { content: [{ type: "text", text: describeDashboard(dashboard) }], structuredContent: { ...dashboard } };
      } catch (error) {
        logFailure("show_dashboard", error);
        return toolError(
          "The sales database couldn't answer just now, so the dashboard couldn't be built. Try the same call again in a moment; if it keeps failing, tell the user the sales data is unavailable right now.",
        );
      }
    },
  );
}
