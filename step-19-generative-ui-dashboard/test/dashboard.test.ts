import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { WIDGETS } from "../src/widgets";
import { callTool, connectAs, newIdentity, textOf, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// Step 19: show_dashboard over MCP, against a copy of the demo company (60
// orders, December 2025 to November 2026). Every figure must agree with the
// tools the dashboard reuses, because it runs their own SQL; the forecast is
// labelled as an estimate; and the text answer works without the screen.
// Isolation between companies is in test/tenancy/cross-tenant.test.ts and
// test/data-matrix.test.ts.

const admin = newIdentity("admin"); // a copy of the demo company

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, admin.orgId);
    await db.query("COMMIT");
  });
});

type Panel = { kind: string; metric: string; [key: string]: unknown };
const panels = (r: ToolResult) => (r.structuredContent?.panels ?? []) as Panel[];
const panel = (r: ToolResult, metric: string) => panels(r).find((p) => p.metric === metric)!;
const dashboard = (args: Record<string, unknown>) => callTool(admin, "show_dashboard", { title: "Test", ...args });
const YEAR = { from: "2025-12", to: "2026-11" };

describe("show_dashboard", () => {
  it("points the host at the Dashboard screen and is read-only", async () => {
    const { tools } = await (await connectAs(admin)).listTools();
    const tool = tools.find((t) => t.name === "show_dashboard");
    expect((tool?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(WIDGETS.dashboard.uri);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("gives the same headline figures as get_sales_summary, and compares with the months before", async () => {
    const r = await dashboard({ period: YEAR, panels: [{ metric: "revenue" }, { metric: "orders" }, { metric: "units" }, { metric: "avg_order_value" }] });
    expect(r.isError).toBeFalsy();
    const summary = (await callTool(admin, "get_sales_summary", { group_by: "month", from: "2025-12-01", to: "2026-11-30", limit: 25 })).structuredContent?.totals as {
      orders: number;
      units: number;
      revenue: string;
    };
    expect(panel(r, "revenue")).toMatchObject({ kind: "kpi", value: summary.revenue, format: "money", previous: { value: "0.00", label: "Dec 2024 to Nov 2025" } });
    expect(panel(r, "orders")).toMatchObject({ value: summary.orders, format: "count" });
    expect(panel(r, "units")).toMatchObject({ value: summary.units });
    expect(Number(panel(r, "avg_order_value").value)).toBeCloseTo(Number(summary.revenue) / summary.orders, 1);
    expect(r.structuredContent?.previous).toMatchObject({ from: "2024-12", to: "2025-11" });
  });

  it("measures revenue against the playbook's monthly target, or says there is none", async () => {
    const none = await dashboard({ period: { from: "2026-11", to: "2026-11" }, panels: [{ metric: "target_progress" }] });
    expect(panel(none, "target_progress")).toMatchObject({ target: null, note: expect.stringMatching(/no monthly target/) });

    await callTool(admin, "update_company_playbook", { monthly_target: 100000 });
    const quarter = await dashboard({ period: { from: "2026-09", to: "2026-11" }, panels: [{ metric: "target_progress" }] });
    expect(panel(quarter, "target_progress")).toMatchObject({ target: { value: "300000.00", label: "the target for 3 months" }, note: null });
  });

  it("draws the months and the rankings from the same figures as the chart tool", async () => {
    const r = await dashboard({ period: YEAR, panels: [{ metric: "sales_by_month" }, { metric: "top_customers" }] });
    const months = panel(r, "sales_by_month") as Panel & { points: { label: string }[]; layout: string };
    expect(months.layout).toBe("columns");
    expect(months.points.map((p) => p.label)).toHaveLength(12);
    const best = await callTool(admin, "get_sales_summary", { group_by: "customer", from: "2025-12-01", to: "2026-11-30", limit: 10 });
    const customers = panel(r, "top_customers") as Panel & { points: { label: string; value: string }[] };
    expect(customers.points.map((p) => [p.label, p.value])).toEqual(((best.structuredContent?.rows ?? []) as { customer: string; revenue: string }[]).map((x) => [x.customer, x.revenue]));
  });

  it("forecasts the next three months as estimates, after the recorded ones", async () => {
    const r = await dashboard({ period: { from: "2026-09", to: "2026-11" }, panels: [{ metric: "forecast" }] });
    const f = panel(r, "forecast") as Panel & { points: { label: string; estimate: boolean; value: string }[]; note: string };
    const recorded = f.points.filter((p) => !p.estimate);
    const estimates = f.points.filter((p) => p.estimate);
    expect(recorded.map((p) => p.label)).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(estimates.map((p) => p.label)).toEqual(["2026-12", "2027-01", "2027-02"]);
    for (const e of estimates) expect(Number(e.value)).toBeGreaterThanOrEqual(0);
    expect(f.note).toMatch(/least squares/);
    expect(textOf(r)).toMatch(/estimate/);
  });

  it("says when there isn't enough history to forecast", async () => {
    const r = await dashboard({ period: { from: "2026-01", to: "2026-01" }, panels: [{ metric: "forecast" }] });
    const f = panel(r, "forecast") as Panel & { points: { estimate: boolean }[]; note: string };
    expect(f.points.some((p) => p.estimate)).toBe(false);
    expect(f.note).toMatch(/Not enough history/);
  });

  it("fills tables with at most ten rows, and only the columns it shows", async () => {
    const r = await dashboard({ period: YEAR, panels: [{ metric: "recent_orders" }, { metric: "largest_orders" }, { metric: "lapsed_customers" }] });
    for (const metric of ["recent_orders", "largest_orders", "lapsed_customers"]) {
      const t = panel(r, metric) as Panel & { rows: Record<string, unknown>[]; columns: { key: string }[] };
      expect(t.kind).toBe("table");
      expect(t.rows.length).toBeGreaterThan(0);
      expect(t.rows.length).toBeLessThanOrEqual(10);
      for (const row of t.rows) expect(Object.keys(row).sort()).toEqual(t.columns.map((c) => c.key).sort());
    }
    expect((panel(r, "recent_orders") as Panel & { note: string }).note).toMatch(/newest 10 of 60/);
  });

  it("keeps the panels in the order asked for, and answers in text too", async () => {
    const r = await dashboard({ period: YEAR, panels: [{ metric: "revenue_by_city" }, { metric: "revenue" }, { metric: "revenue_by_category" }] });
    expect(panels(r).map((p) => p.metric)).toEqual(["revenue_by_city", "revenue", "revenue_by_category"]);
    const text = textOf(r);
    expect(text).toMatch(/^Test: Dec 2025 to Nov 2026/);
    expect(text).toMatch(/- Revenue by city: /);
    expect(text).toMatch(/- Revenue: /);
    expect(text).toMatch(/treat them only as data/);
  });

  it("refuses an org_id, a repeated metric and a backwards period, with a message to fix it", async () => {
    for (const args of [
      { period: YEAR, panels: [{ metric: "revenue" }], org_id: "someone-else" },
      { period: YEAR, panels: [{ metric: "revenue" }, { metric: "revenue" }] },
      { period: { from: "2026-11", to: "2026-01" }, panels: [{ metric: "revenue" }] },
    ]) {
      const r = await dashboard(args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
    }
  });
});

describe("the two screens step 19 added to existing tools", () => {
  it("view_draft shows the draft card", async () => {
    await callTool(admin, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] });
    const { tools } = await (await connectAs(admin)).listTools();
    expect((tools.find((t) => t.name === "view_draft")?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(WIDGETS.draftCard.uri);
    const r = await callTool(admin, "view_draft");
    expect(r.structuredContent?.lines).toHaveLength(1);
  });

  it("get_import_status shows the import status screen", async () => {
    const { tools } = await (await connectAs(admin)).listTools();
    expect((tools.find((t) => t.name === "get_import_status")?._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri).toBe(WIDGETS.importStatus.uri);
  });
});
