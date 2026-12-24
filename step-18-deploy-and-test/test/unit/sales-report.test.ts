import { describe, expect, it } from "vitest";
import { addUp, calendarYear, lastDay, monthCount, monthsOf, Period, periodLabel, TOP, type PageTotals } from "../../src/sales-report";

// The sales report's arithmetic (steps 13 and 14), without a database or a
// Workflow: the period rules and how pages are added together.

const year2025 = { from: "2025-01", to: "2025-12" };
const page = (p: Partial<PageTotals>): PageTotals => ({ orders: 0, lastOrderId: null, months: [], products: [], customers: [], ...p });

describe("the period", () => {
  it("accepts 1 to 24 whole months", () => {
    expect(Period.safeParse({ from: "2025-07", to: "2025-07" }).success).toBe(true);
    expect(Period.safeParse({ from: "2025-01", to: "2026-12" }).success).toBe(true);
  });

  it.each([
    ["more than 24 months", { from: "2024-01", to: "2026-01" }],
    ["from after to", { from: "2025-08", to: "2025-07" }],
    ["month 13", { from: "2025-13", to: "2025-13" }],
    ["a day, not a month", { from: "2025-07-01", to: "2025-07" }],
    ["an extra field", { from: "2025-01", to: "2025-02", org_id: "org-b" }],
  ])("refuses %s", (_why, period) => {
    expect(Period.safeParse(period).success).toBe(false);
  });

  it("counts and lists months across a new year", () => {
    expect(monthCount({ from: "2025-11", to: "2026-02" })).toBe(4);
    expect(monthsOf({ from: "2025-11", to: "2026-02" })).toEqual(["2025-11", "2025-12", "2026-01", "2026-02"]);
  });

  it("finds the last day of a month, leap years included", () => {
    expect(lastDay({ from: "2024-02", to: "2024-02" })).toBe("2024-02-29");
    expect(lastDay({ from: "2025-02", to: "2025-02" })).toBe("2025-02-28");
    expect(lastDay({ from: "2025-01", to: "2025-12" })).toBe("2025-12-31");
  });

  it("names a calendar year by its year, and any other period by its months", () => {
    expect(calendarYear(year2025)).toBe(2025);
    expect(periodLabel(year2025)).toBe("2025");
    expect(calendarYear({ from: "2025-07", to: "2026-06" })).toBeNull();
    expect(periodLabel({ from: "2025-07", to: "2026-06" })).toBe("2025-07 to 2026-06");
  });
});

describe("addUp", () => {
  it("adds the same month, product and customer across pages", () => {
    const report = addUp(year2025, [
      page({ months: [{ month: "2025-03", orders: 2, units: 5, cents: 1050 }], products: [{ id: "7", orders: 2, units: 5, cents: 1050 }], customers: [{ id: "1", orders: 2, units: 5, cents: 1050 }] }),
      page({ months: [{ month: "2025-03", orders: 1, units: 1, cents: 99 }], products: [{ id: "7", orders: 1, units: 1, cents: 99 }], customers: [{ id: "2", orders: 1, units: 1, cents: 99 }] }),
    ]);
    expect(report.totals).toEqual({ orders: 3, units: 6, revenue: "11.49", customers: 2, products: 1 });
    expect(report.by_month.find((m) => m.month === "2025-03")).toEqual({ month: "2025-03", orders: 3, units: 6, revenue: "11.49" });
    expect(report.top_products[0]).toEqual({ id: "7", orders: 3, units: 6, revenue: "11.49", share_percent: 100 });
  });

  it("shows every month of the period, a month with no sales as zero", () => {
    const report = addUp(year2025, []);
    expect(report.by_month).toHaveLength(12);
    expect(report.by_month[0]).toEqual({ month: "2025-01", orders: 0, units: 0, revenue: "0.00" });
    expect(report.totals.revenue).toBe("0.00");
  });

  it("adds money in whole cents, so it never rounds (0.10 + 0.20 is 0.30)", () => {
    const report = addUp(year2025, [
      page({ months: [{ month: "2025-01", orders: 1, units: 1, cents: 10 }] }),
      page({ months: [{ month: "2025-01", orders: 1, units: 1, cents: 20 }] }),
    ]);
    expect(report.totals.revenue).toBe("0.30");
  });

  it("lists the top products by revenue, ties by ID, and no more than TOP", () => {
    const products = Array.from({ length: TOP + 3 }, (_, i) => ({ id: String(i + 1), orders: 1, units: 1, cents: i < 2 ? 500 : 100 }));
    const report = addUp(year2025, [page({ months: [{ month: "2025-01", orders: 13, units: 13, cents: 2100 }], products })]);
    expect(report.top_products).toHaveLength(TOP);
    expect(report.top_products.slice(0, 3).map((p) => p.id)).toEqual(["1", "2", "3"]);
  });

  it("gives the same report for the same pages, in any order (a retried step changes nothing)", () => {
    const a = page({ months: [{ month: "2025-01", orders: 1, units: 2, cents: 300 }], products: [{ id: "1", orders: 1, units: 2, cents: 300 }] });
    const b = page({ months: [{ month: "2025-02", orders: 1, units: 1, cents: 300 }], products: [{ id: "2", orders: 1, units: 1, cents: 300 }] });
    expect(addUp(year2025, [a, b])).toEqual(addUp(year2025, [b, a]));
  });
});
