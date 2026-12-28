import { describe, expect, it } from "vitest";
import cases from "../../evals/dashboard-intents.json";
import { DashboardCases, monthsIn, scoreDashboard, type DashboardCase } from "../../evals/dashboard-intents";
import { METRIC_NAMES } from "../../src/dashboard";
import { SCOPE, TOOL_SCOPES } from "../../src/scopes";
import { WIDGETS } from "../../src/widgets";

// The dashboard eval set, checked on every push: a renamed tool, screen or
// metric shows up here before anyone runs the eval by hand or pays for it.

const parsed = DashboardCases.parse(cases);
const widgetUris: string[] = Object.values(WIDGETS).map((w) => w.uri);
const metrics: readonly string[] = METRIC_NAMES;

describe("evals/dashboard-intents.json", () => {
  it("has 20 cases with unique IDs, covering all ten intents", () => {
    expect(new Set(parsed.map((c) => c.id)).size).toBe(20);
    expect(new Set(parsed.map((c) => c.intent)).size).toBe(10);
  });

  it("asks for a dashboard in twelve and for another screen in eight", () => {
    const wantsDashboard = (c: DashboardCase) => c.expected.tool === "show_dashboard" || c.expected.also_ok.includes("show_dashboard");
    expect(parsed.filter(wantsDashboard)).toHaveLength(12);
    expect(new Set(parsed.filter((c) => !wantsDashboard(c)).map((c) => c.expected.widget)).size).toBeGreaterThanOrEqual(6);
  });

  it("names only tools, screens and metrics the server has", () => {
    for (const c of parsed) {
      for (const tool of [c.expected.tool, ...c.expected.also_ok]) expect(TOOL_SCOPES[tool], `${c.id}: ${tool}`).toBeDefined();
      if (c.expected.widget) expect(widgetUris, c.id).toContain(c.expected.widget);
      for (const m of [...c.expected.panels, ...c.expected.no_panels]) expect(metrics, `${c.id}: ${m}`).toContain(m);
    }
  });

  it("checks panels only where a dashboard is expected, and never more than fit on one", () => {
    for (const c of parsed) {
      if (c.expected.panels.length === 0) continue;
      expect([c.expected.tool, ...c.expected.also_ok], c.id).toContain("show_dashboard");
      expect(c.expected.panels.length, c.id).toBeLessThanOrEqual(6);
    }
  });

  it("sends only read tools through the connector, so the run changes nothing", () => {
    for (const c of parsed.filter((x) => x.connector)) {
      for (const tool of [c.expected.tool, ...c.expected.also_ok]) expect(TOOL_SCOPES[tool], `${c.id}: ${tool}`).toBe(SCOPE.read);
    }
  });
});

describe("scoreDashboard", () => {
  const byId = (id: string) => parsed.find((c) => c.id === id)!;
  // The screens the tools in these tests show (the real map comes from tools/list).
  const SCREENS: Record<string, string> = { show_dashboard: WIDGETS.dashboard.uri, get_sales_summary: WIDGETS.salesChart.uri };
  const widgetOf = (tool: string) => SCREENS[tool] ?? null;
  const show = (panels: string[], period = { from: "2026-07", to: "2026-09" }) => ({
    name: "show_dashboard",
    input: { title: "Q3", period, panels: panels.map((metric) => ({ metric })) },
  });

  it("counts months inclusively", () => {
    expect(monthsIn({ from: "2026-07", to: "2026-09" })).toBe(3);
    expect(monthsIn({ from: "2025-12", to: "2026-01" })).toBe(2);
    expect(monthsIn(undefined)).toBeNull();
  });

  it("passes a dashboard with the needed panels, extra panels allowed", () => {
    expect(scoreDashboard(byId("di-02"), [show(["revenue", "orders", "top_products", "avg_order_value"])], widgetOf)).toEqual({
      tool: true,
      widget: true,
      panels: true,
      pass: true,
    });
  });

  it("fails a missing panel, an unwanted panel and the wrong number of months", () => {
    expect(scoreDashboard(byId("di-02"), [show(["revenue", "orders"])], widgetOf).pass).toBe(false);
    expect(scoreDashboard(byId("di-01"), [show(["revenue", "orders", "forecast"], { from: "2026-11", to: "2026-11" })], widgetOf).pass).toBe(false);
    expect(scoreDashboard(byId("di-02"), [show(["revenue", "orders", "top_products"], { from: "2026-07", to: "2026-12" })], widgetOf).pass).toBe(
      false,
    );
  });

  it("fails a dashboard where a simpler screen was right", () => {
    expect(scoreDashboard(byId("di-13"), [show(["sales_by_month"])], widgetOf)).toMatchObject({ tool: false, pass: false });
    expect(scoreDashboard(byId("di-13"), [{ name: "get_sales_summary", input: { group_by: "month" } }], widgetOf).pass).toBe(true);
  });

  it("checks the review's panels on its later show_dashboard call", () => {
    const review = byId("di-10");
    const settings = { name: "get_company_settings", input: {} };
    const six = ["revenue", "orders", "avg_order_value", "target_progress", "top_products", "top_customers"];
    // Part 1 sees only the first call: the panels aren't known yet.
    expect(scoreDashboard(review, [settings], widgetOf)).toMatchObject({ tool: true, panels: null, pass: true });
    expect(scoreDashboard(review, [settings, show(six, { from: "2026-11", to: "2026-11" })], widgetOf).pass).toBe(true);
    expect(scoreDashboard(review, [settings, show(six.slice(0, 3), { from: "2026-11", to: "2026-11" })], widgetOf).pass).toBe(false);
  });

  it("scores the first step: tools called together count as one choice", () => {
    const settings = { name: "get_company_settings", input: {} };
    const question = { name: "answer_business_question", input: { question: "monthly_revenue" } };
    const forecast = show(["forecast"], { from: "2026-01", to: "2026-11" });
    // A dashboard called beside another tool in the first step passes...
    expect(scoreDashboard(byId("di-04"), [question, forecast], widgetOf, 2).pass).toBe(true);
    // ...but not when it only comes in a later step.
    expect(scoreDashboard(byId("di-04"), [question, settings, forecast], widgetOf, 2).pass).toBe(false);
    // A dashboard beside the right tool still fails a request that isn't one.
    expect(scoreDashboard(byId("di-13"), [{ name: "get_sales_summary", input: {} }, show(["sales_by_month"])], widgetOf, 2).tool).toBe(false);
  });

  it("fails no tool at all", () => {
    expect(scoreDashboard(byId("di-04"), [], widgetOf).pass).toBe(false);
  });
});
