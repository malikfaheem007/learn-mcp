import { describe, expect, it } from "vitest";
import cases from "../../evals/tool-choice.json";
import { EvalCases, scoreCall, type EvalCase } from "../../evals/tool-choice";
import { SCOPE, TOOL_SCOPES } from "../../src/scopes";
import { WIDGETS } from "../../src/widgets";

// The eval set itself, checked on every push: a renamed or removed tool, or a
// widget that no longer exists, shows up here before anyone pays for a run.

const parsed = EvalCases.parse(cases);
const widgetUris: string[] = Object.values(WIDGETS).map((w) => w.uri);

describe("evals/tool-choice.json", () => {
  it("has 30 cases with unique IDs, from both a manager and staff", () => {
    expect(new Set(parsed.map((c) => c.id)).size).toBe(30);
    expect(parsed.some((c) => c.role === "manager")).toBe(true);
    expect(parsed.some((c) => c.role === "staff")).toBe(true);
  });

  it("names only tools the server has", () => {
    for (const c of parsed) {
      for (const tool of [c.expected.tool, ...c.expected.also_ok]) expect(TOOL_SCOPES[tool], `${c.id}: ${tool}`).toBeDefined();
    }
  });

  it("names only screens the server has", () => {
    for (const c of parsed) if (c.expected.widget) expect(widgetUris, c.id).toContain(c.expected.widget);
  });

  it("sends only read tools through the connector, so the run changes nothing", () => {
    const connector = parsed.filter((c) => c.connector);
    expect(connector.length).toBeGreaterThanOrEqual(6);
    for (const c of connector) expect(TOOL_SCOPES[c.expected.tool], c.id).toBe(SCOPE.read);
  });
});

describe("scoreCall", () => {
  const c: EvalCase = parsed.find((x) => x.id === "tc-01")!;
  const widgetOf = (tool: string) => (tool === "get_sales_summary" ? "ui://stockroom/sales-chart.html" : null);

  it("passes the expected tool with the expected arguments and screen", () => {
    expect(scoreCall(c, { name: "get_sales_summary", input: { group_by: "month", from: "2026-01-01" } }, widgetOf).pass).toBe(true);
  });

  it("fails a wrong argument, a wrong tool, and no tool at all", () => {
    expect(scoreCall(c, { name: "get_sales_summary", input: { group_by: "product", from: "2026-01-01" } }, widgetOf).pass).toBe(false);
    expect(scoreCall(c, { name: "list_orders", input: {} }, widgetOf).pass).toBe(false);
    expect(scoreCall(c, undefined, widgetOf).pass).toBe(false);
  });

  it("accepts an also_ok tool without checking the expected tool's arguments", () => {
    const tc02 = parsed.find((x) => x.id === "tc-02")!;
    expect(scoreCall(tc02, { name: "answer_business_question", input: { question: "top_products" } }, widgetOf).pass).toBe(true);
  });
});
