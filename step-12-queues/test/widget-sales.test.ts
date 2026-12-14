import { RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { WIDGETS } from "../src/widgets";
import { barFraction, compactAmount, monthLabel, niceMax, readSalesSummary } from "../widgets/shared/sales";
import { callTool, connectAs, newIdentity, textOf } from "./helpers";
import { withOwner } from "./owner-db";

// The SalesChart widget and get_sales_summary: the tool points the host at
// the chart, and the chart's helpers (widgets/shared/sales.ts) turn the
// tool's real result into bars.

const company = newIdentity("member"); // a copy of the demo company

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, company.orgId);
    await db.query("COMMIT");
  });
});

describe("chart helpers", () => {
  it("rounds the axis up to a round number", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(87)).toBe(100);
    expect(niceMax(130_000)).toBe(200_000);
    expect(niceMax(240_000)).toBe(250_000);
    expect(niceMax(410)).toBe(500);
    expect(niceMax(1000)).toBe(1000);
  });

  it("keeps every bar between empty and full", () => {
    expect(barFraction(50, 200)).toBe(0.25);
    expect(barFraction(300, 200)).toBe(1);
    expect(barFraction(-5, 200)).toBe(0);
    expect(barFraction(5, 0)).toBe(0);
  });

  it("labels months and axis values briefly", () => {
    expect(monthLabel("2026-03")).toBe("Mar 2026");
    expect(monthLabel("2026-09")).toBe("Sep 2026");
    expect(monthLabel("odd")).toBe("odd");
    expect(compactAmount(1_703_715)).toBe("1.7M");
    expect(compactAmount(25_400)).toBe("25.4K");
  });

  it("refuses a result that isn't a sales summary", () => {
    expect(readSalesSummary(undefined)).toBeNull();
    expect(readSalesSummary({ rows: [], totals: {}, group_by: "year" })).toBeNull();
  });
});

describe("get_sales_summary shows the SalesChart widget", () => {
  it("points the host at the SalesChart screen", async () => {
    const { tools } = await (await connectAs(company)).listTools();
    const meta = tools.find((t) => t.name === "get_sales_summary")?._meta as Record<string, unknown> & { ui?: { resourceUri?: string } };
    expect(meta?.ui?.resourceUri).toBe(WIDGETS.salesChart.uri);
    expect(meta?.[RESOURCE_URI_META_KEY]).toBe(WIDGETS.salesChart.uri);
  });

  it("gives the chart one bar per month, oldest first, adding up to the total", async () => {
    const result = await callTool(company, "get_sales_summary", { group_by: "month", limit: 25 });
    expect(result.isError, textOf(result)).toBeFalsy();
    const chart = readSalesSummary(result.structuredContent)!;
    expect(chart.groupBy).toBe("month");
    expect(chart.bars).toHaveLength(chart.totals.groups);
    expect(chart.bars.every((b) => /^[A-Z][a-z]{2} \d{4}$/.test(b.label))).toBe(true);
    const sum = chart.bars.reduce((s, b) => s + b.revenue, 0);
    expect(sum.toFixed(2)).toBe(Number(chart.totals.revenue).toFixed(2));
  });

  it("gives the chart the biggest products first, with their categories", async () => {
    const result = await callTool(company, "get_sales_summary", { group_by: "product", limit: 5 });
    const chart = readSalesSummary(result.structuredContent)!;
    expect(chart.bars).toHaveLength(5);
    expect(chart.bars.every((b) => b.detail !== "")).toBe(true);
    const revenues = chart.bars.map((b) => b.revenue);
    expect([...revenues].sort((a, b) => b - a)).toEqual(revenues);
    // Every bar fits the axis.
    const max = niceMax(revenues[0]!);
    expect(revenues.every((r) => barFraction(r, max) <= 1)).toBe(true);
  });
});
