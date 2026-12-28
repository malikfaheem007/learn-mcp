import { describe, expect, it } from "vitest";
import { PARTS, WIDGETS } from "../../src/widgets";
import {
  PART_NAMES,
  axisMax,
  barFraction,
  changeBetween,
  columnLabel,
  compactAmount,
  formatValue,
  niceMax,
  progressTowards,
} from "../../widgets/shared/ui/parts";

// Step 19: the widget library (widgets/shared/ui/). These are its plain
// functions, which every part uses to format and measure values, and the
// promises the library makes: every screen is built from its parts, and the
// model can read what each part and screen is for.

describe("formatValue: one way to show a number in every part", () => {
  it("shows money as the database sent it, with two decimals", () => {
    expect(formatValue("1703715.5", "money")).toBe("1,703,715.50");
    expect(formatValue(0, "money")).toBe("0.00");
  });

  it("adds a three-letter currency only when one is given", () => {
    expect(formatValue("1250", "money", "PKR")).toBe("PKR 1,250.00");
    expect(formatValue("1250", "money", null)).toBe("1,250.00");
    // Anything that isn't a currency code is left out, not shown.
    expect(formatValue("1250", "money", "<b>")).toBe("1,250.00");
  });

  it("shows counts and percents", () => {
    expect(formatValue(12345, "count")).toBe("12,345");
    expect(formatValue(12.345, "percent")).toBe("12.3%");
  });

  it("shows nothing for a missing value", () => {
    expect(formatValue(null, "money")).toBe("");
    expect(formatValue(undefined, "count")).toBe("");
    expect(formatValue("", "percent")).toBe("");
  });
});

describe("KPI card: change and target", () => {
  it("works out the change from the previous period", () => {
    expect(changeBetween("1100", "1000")).toEqual({ percent: 10, direction: "up" });
    expect(changeBetween(750, 1000)).toEqual({ percent: -25, direction: "down" });
    expect(changeBetween(5, 5)).toEqual({ percent: 0, direction: "flat" });
  });

  it("gives no percent when the previous period had nothing", () => {
    expect(changeBetween(500, 0)).toEqual({ percent: null, direction: "up" });
  });

  it("measures progress towards a target, and lets the text pass 100%", () => {
    expect(progressTowards(250, 1000)).toEqual({ fraction: 0.25, percent: 25 });
    expect(progressTowards("1500", "1000")).toEqual({ fraction: 1, percent: 150 });
    expect(progressTowards(100, 0)).toEqual({ fraction: 0, percent: 0 });
  });
});

describe("bar chart: axis and labels", () => {
  it("rounds the axis up to a round number", () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(87)).toBe(100);
    expect(niceMax(1_703_715)).toBe(2_000_000);
    expect(niceMax(230)).toBe(250);
  });

  it("keeps every bar between empty and full", () => {
    expect(barFraction(50, 200)).toBe(0.25);
    expect(barFraction(-10, 200)).toBe(0);
    expect(barFraction(500, 200)).toBe(1);
    expect(barFraction(5, 0)).toBe(0);
  });

  it("ignores negative values for the axis", () => {
    const point = (value: number) => ({ key: String(value), label: String(value), value, valueText: value });
    expect(axisMax([point(-500), point(80)])).toBe(100);
    expect(axisMax([])).toBe(1);
  });

  it("shortens labels only when there are many columns", () => {
    expect(columnLabel("Mar 2026", 6)).toBe("Mar 2026");
    expect(columnLabel("Mar 2026", 12)).toBe("Mar");
    expect(compactAmount(25_400)).toBe("25.4K");
  });
});

describe("the library and the screens built from it", () => {
  it("describes every part of the library for the model, and no other", () => {
    expect(Object.keys(PARTS).sort()).toEqual([...PART_NAMES].sort());
    for (const part of Object.values(PARTS)) {
      // Each says what it shows, when it is right and when it is wrong.
      expect(part.description).toMatch(/Right (for|when)/);
    }
  });

  it("builds every screen only from the library's parts, and uses every part", () => {
    const used = new Set<string>();
    for (const widget of Object.values(WIDGETS)) {
      expect(widget.parts.length, widget.name).toBeGreaterThan(0);
      for (const part of widget.parts) {
        expect(PART_NAMES, `${widget.name} uses ${part}`).toContain(part);
        used.add(part);
      }
    }
    expect([...used].sort()).toEqual([...PART_NAMES].sort());
  });

  it("tells the model when to pick each screen", () => {
    for (const widget of Object.values(WIDGETS)) {
      expect(widget.description, widget.name).toMatch(/^Shown by [a-z_]+: /);
      expect(widget.description, widget.name).toMatch(/Pick it (to|for|whenever)/);
    }
  });

  // The widgets' sources, as text: each screen imports its parts from the
  // library instead of drawing its own tables and charts.
  const mains = import.meta.glob("../../widgets/*/main.tsx", { query: "?raw", import: "default", eager: true });

  it("finds the widgets", () => {
    expect(Object.keys(mains).length).toBe(Object.keys(WIDGETS).length);
  });

  it.each(Object.keys(mains))("%s is put together from the library", (path) => {
    expect(mains[path]).toMatch(/from "\.\.\/shared\/ui"/);
    expect(mains[path]).toMatch(/<WidgetShell /);
    // No hand-made <table> of figures or chart <svg> outside the library
    // (the order form's input lines are the one table of fields).
    expect(mains[path]).not.toMatch(/<svg/);
  });
});
