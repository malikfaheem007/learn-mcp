import { z } from "zod";

// The dashboard eval set (step 19): 20 realistic requests, each with the tool
// the model should call first, the screen (widget) it should end up with and,
// for a dashboard, the panels the answer needs. Twelve should get a dashboard;
// eight should NOT (one breakdown, a list of orders, a form, a draft, an
// import, a report), because generative UI is also about not building a
// dashboard when a simpler screen answers.
//
// Shared by `npm run eval:dashboard` (scripts/eval-dashboard.ts), which sends
// the requests to the Claude API, and test/unit/dashboard-intents.test.ts,
// which checks the file on every push. The manual pass in claude.ai and
// ChatGPT (evals/dashboard-manual-pass.md) scores by the same rules.

const Widget = z.string().startsWith("ui://stockroom/").nullable();
// A show_dashboard metric. The script runs in plain Node, which can't load src/, so
// test/unit/dashboard-intents.test.ts checks each name against src/dashboard.ts.
const Metric = z.string().regex(/^[a-z_]{1,40}$/);

export const DashboardCase = z.strictObject({
  id: z.string().regex(/^di-\d{2}$/),
  // Which of the ten intents in NOTES.md (prompt 2) it tests.
  intent: z.int().min(1).max(10),
  role: z.enum(["manager", "staff"]),
  prompt: z.string().min(5).max(300),
  expected: z.strictObject({
    tool: z.string(),
    // Other first calls that are also right, with the reason in `note`.
    also_ok: z.array(z.string()).default([]),
    // The screen the user should end up with.
    widget: Widget,
    // For a dashboard: metrics that must be among its panels (others are
    // allowed: the model may add a fitting panel), and metrics that must not
    // be (a forecast nobody asked for).
    panels: z.array(Metric).default([]),
    no_panels: z.array(Metric).default([]),
    // The number of months the period must cover, when the request names it.
    months: z.int().min(1).max(24).optional(),
  }),
  // In the connector run (part 2): only cases whose tools only read.
  connector: z.boolean().default(true),
  note: z.string().max(300).optional(),
});
export type DashboardCase = z.infer<typeof DashboardCase>;

export const DashboardCases = z.array(DashboardCase).length(20);

// ------------------------------------------------------------ scoring

export type ToolCall = { name: string; input: unknown };

export type DashboardScore = {
  tool: boolean; // the first step calls the expected tool or one of also_ok
  widget: boolean; // that call shows the expected screen (any screen for an also_ok tool)
  panels: boolean | null; // the first show_dashboard call has the needed panels; null if none was seen
  pass: boolean;
};

// "2026-07" to "2026-09" is 3 months.
const index = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
export function monthsIn(period: unknown): number | null {
  const p = period as { from?: unknown; to?: unknown } | undefined;
  if (typeof p?.from !== "string" || typeof p?.to !== "string") return null;
  return index(p.to) - index(p.from) + 1;
}

// The panels a show_dashboard call asked for, as metric names.
export function metricsOf(input: unknown): string[] {
  const panels = (input as { panels?: unknown } | undefined)?.panels;
  return Array.isArray(panels)
    ? panels.flatMap((p) => (typeof (p as { metric?: unknown })?.metric === "string" ? [(p as { metric: string }).metric] : []))
    : [];
}

export function panelsOk(c: DashboardCase, input: unknown): boolean {
  const metrics = metricsOf(input);
  const months = monthsIn((input as { period?: unknown } | undefined)?.period);
  return (
    c.expected.panels.every((m) => metrics.includes(m)) &&
    !c.expected.no_panels.some((m) => metrics.includes(m)) &&
    (c.expected.months === undefined || months === c.expected.months)
  );
}

// `calls` are the calls the model made, in order. The first `firstStep` of them
// were made together, in the model's first step: Claude often calls two or
// three tools at once (get_company_settings beside show_dashboard), and their
// order within the step means nothing. So the tool passes if the expected
// tool, or an also_ok one, is in that first step; but for a request that is
// NOT a dashboard, a show_dashboard in the first step fails it, because the
// user then gets a dashboard they didn't need.
// `widgetOf` gives each tool's screen from the server's own tools/list.
export function scoreDashboard(c: DashboardCase, calls: ToolCall[], widgetOf: (tool: string) => string | null, firstStep = 1): DashboardScore {
  const step = calls.slice(0, Math.max(1, firstStep));
  const wantsPanels = c.expected.panels.length > 0 || c.expected.no_panels.length > 0 || c.expected.months !== undefined;
  if (step.length === 0) return { tool: false, widget: false, panels: wantsPanels ? false : null, pass: false };
  const allowsDashboard = c.expected.tool === "show_dashboard" || c.expected.also_ok.includes("show_dashboard");
  const chosen = step.find((x) => x.name === c.expected.tool) ?? step.find((x) => c.expected.also_ok.includes(x.name));
  const unwanted = !allowsDashboard && step.some((x) => x.name === "show_dashboard");
  const tool = chosen !== undefined && !unwanted;
  const widget = tool && (chosen.name === c.expected.tool ? widgetOf(chosen.name) === c.expected.widget : true);
  // Panels are checked on the first dashboard in the whole answer, so the
  // monthly review's dashboard counts even when it comes after the settings.
  const dashboard = calls.find((x) => x.name === "show_dashboard");
  const panels = wantsPanels && dashboard ? panelsOk(c, dashboard.input) : null;
  return { tool, widget, panels, pass: tool && widget && panels !== false };
}
