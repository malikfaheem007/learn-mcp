import { z } from "zod";

// The tool-choice eval set (step 17): realistic requests from a sales manager
// and staff, each with the tool the model should call first, the arguments
// that matter, and the screen (widget) that tool shows. Shared by
// `npm run evals` (scripts/evals.ts), which sends them to the Claude API, and by
// test/unit/eval-cases.test.ts, which checks the file itself on every push, so
// both read and score the cases in exactly the same way.

// A widget is a ui:// resource (src/widgets.ts), or none for a text answer.
const Widget = z.string().startsWith("ui://stockroom/").nullable();

export const EvalCase = z.strictObject({
  id: z.string().regex(/^tc-\d{2}$/),
  // Who would ask it: the manager runs the company, staff take orders.
  role: z.enum(["manager", "staff"]),
  prompt: z.string().min(5).max(300),
  expected: z.strictObject({
    // The tool the model should call FIRST. When it needs an ID it can't know
    // yet (a product, a report), the first call is the one that finds it.
    tool: z.string(),
    // Other first calls that are also right, each with a reason in `note`.
    also_ok: z.array(z.string()).default([]),
    // Arguments that must match exactly (a partial list: others are free).
    arguments: z.record(z.string(), z.unknown()).default({}),
    // Free-text arguments: each must contain this text, ignoring case.
    arguments_contain: z.record(z.string(), z.string()).default({}),
    // The screen the expected tool shows.
    widget: Widget,
  }),
  // In the short connector run (part 2), which really calls the deployed
  // server: only read-only tools, so nothing is changed.
  connector: z.boolean().default(false),
  note: z.string().max(300).optional(),
});
export type EvalCase = z.infer<typeof EvalCase>;

export const EvalCases = z.array(EvalCase).length(30);

// ------------------------------------------------------------ scoring

export type ToolCall = { name: string; input: unknown };

export type Score = {
  tool: boolean; // the first call is the expected tool or one of also_ok
  arguments: boolean; // the expected arguments are there (only for the expected tool)
  widget: boolean; // the chosen tool shows the expected screen
  pass: boolean;
};

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);

// Deep equality on plain JSON values, case-insensitive for strings, so
// "Member" and "member" count as the same choice.
function same(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    return ka.length === Object.keys(b as object).length && ka.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return lower(a) === lower(b);
}

// `widgetOf` gives the screen each tool shows, read from the server's own
// tools/list (_meta.ui.resourceUri), so the eval never guesses it.
export function scoreCall(c: EvalCase, call: ToolCall | undefined, widgetOf: (tool: string) => string | null): Score {
  if (!call) return { tool: false, arguments: false, widget: false, pass: false };
  const tool = call.name === c.expected.tool || c.expected.also_ok.includes(call.name);
  const input = (call.input ?? {}) as Record<string, unknown>;
  // Arguments are checked only when the model chose the expected tool: an
  // also_ok tool has different arguments.
  const argumentsOk =
    call.name !== c.expected.tool ||
    (Object.entries(c.expected.arguments).every(([k, v]) => same(input[k], v)) &&
      Object.entries(c.expected.arguments_contain).every(([k, text]) => String(input[k] ?? "").toLowerCase().includes(text.toLowerCase())));
  const widget = call.name === c.expected.tool ? widgetOf(call.name) === c.expected.widget : true;
  return { tool, arguments: tool && argumentsOk, widget: tool && widget, pass: tool && argumentsOk && widget };
}
