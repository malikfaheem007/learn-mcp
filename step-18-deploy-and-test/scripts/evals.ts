// npm run evals: does the model choose the right tool, arguments and screen?
//
// Part 1, choice only: reads the tool definitions from the staging server's
// tools/list, sends each of the 30 requests in evals/tool-choice.json to the
// Claude API with those definitions, and scores the FIRST tool the model
// calls. Nothing runs: the API only returns the call the model wants to make.
//
// Part 2, through the MCP connector: the read-only requests (connector: true)
// with the staging server attached, so the API really calls the tools. Only
// read-only tools are switched on in the toolset, so no write can happen even
// if the model tried one. The connector returns no widgets: screens are
// checked by hand in the manual pass (evals/manual-pass.md).
//
// Needs, in the git-ignored .dev.vars:
//   ANTHROPIC_API_KEY     a Claude API key with credits (each run costs a little)
//   STAGING_MCP_URL       the staging server's /mcp URL
//   STAGING_ACCESS_TOKEN  an OAuth access token for it, as a connected client
//                         gets it (it lasts a short time, so get a fresh one)
// Optional: EVAL_MODEL (default claude-opus-5-5).
//
//   npm run evals              both parts, results in evals/results/ (a table
//                              and a JSON file the release gate reads)
//   npm run evals -- --check   only checks evals/tool-choice.json: no network, no cost
//
// Without API credits the script can't run (see NOTES.md): the same 30
// requests are then typed by hand into each client, in evals/manual-pass.md.

import Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { EvalCases, scoreCall, type EvalCase, type Score, type ToolCall } from "../evals/tool-choice.ts";

const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const SERVER = "stockroom";

// What the model is told: no more than a client tells it. The tool
// descriptions themselves are what is being tested.
const SYSTEM =
  "You are an assistant for a staff member of a company that uses Stockroom, an MCP app for its sales data. Today is 2026-12-22. Use the Stockroom tools to answer.";

const cases = EvalCases.parse(JSON.parse(await readFile("evals/tool-choice.json", "utf8")));

if (process.argv.includes("--check")) {
  console.log(`evals/tool-choice.json: ${cases.length} cases, ${cases.filter((c) => c.connector).length} in the connector run. OK.`);
  process.exit(0);
}

const need = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is not set in .dev.vars. See the top of scripts/evals.ts. Without API credits, do the manual pass instead (evals/manual-pass.md).`);
    process.exit(1);
  }
  return value;
};
const apiKey = need("ANTHROPIC_API_KEY");
const stagingUrl = need("STAGING_MCP_URL");
const token = need("STAGING_ACCESS_TOKEN");

// ----------------------------------------------- the staging server's tools

const mcp = new Client({ name: "stockroom-evals", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(stagingUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const { tools } = await mcp.listTools();
await mcp.close();

// The screen each tool shows, from the server's own metadata.
const widgets = new Map(tools.map((t) => [t.name, ((t._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri ?? null) as string | null]));
const widgetOf = (tool: string) => widgets.get(tool) ?? null;
const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);

// The definitions exactly as the server describes them. `$schema` is metadata
// for validators, not part of the tool.
const apiTools: Anthropic.Tool[] = tools.map((t) => {
  const { $schema: _ignored, ...schema } = t.inputSchema as Record<string, unknown>;
  return { name: t.name, description: t.description ?? "", input_schema: schema as Anthropic.Tool.InputSchema };
});

for (const c of cases) {
  if (!widgets.has(c.expected.tool)) throw new Error(`${c.id}: the staging server has no tool ${c.expected.tool}`);
}

const anthropic = new Anthropic({ apiKey });

// No server-side fallback to another model on a refusal: the eval measures
// THIS model's choices, so a refusal is recorded as a result instead.

// ------------------------------------------------- part 1: choice only

type Row = { c: EvalCase; call?: ToolCall; score: Score; outcome: string };
const part1: Row[] = [];
for (const c of cases) {
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 16000,
    // The system prompt and the tool list are the same for every request:
    // cache them, so 29 of the 30 requests pay a fraction for them.
    cache_control: { type: "ephemeral" },
    system: SYSTEM,
    tools: apiTools,
    messages: [{ role: "user", content: c.prompt }],
  });
  const first = response.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
  const call = first ? { name: first.name, input: first.input } : undefined;
  const outcome = response.stop_reason === "refusal" ? "refused" : first ? first.name : "no tool (answered in text)";
  part1.push({ c, call, score: scoreCall(c, call, widgetOf), outcome });
  console.log(`${c.id} ${part1.at(-1)!.score.pass ? "pass" : "FAIL"}  ${outcome}`);
}

// --------------------------------------------- part 2: the MCP connector

type ConnectorRow = { c: EvalCase; calls: ToolCall[]; errors: number; pass: boolean };
const part2: ConnectorRow[] = [];
for (const c of cases.filter((x) => x.connector)) {
  const response = await anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["mcp-client-2025-11-20"],
    system: SYSTEM,
    mcp_servers: [{ type: "url", url: stagingUrl, name: SERVER, authorization_token: token }],
    // Every tool off, then only the read-only ones on: a write tool can't run.
    tools: [{ type: "mcp_toolset", mcp_server_name: SERVER, default_config: { enabled: false }, configs: Object.fromEntries(readOnly.map((n) => [n, { enabled: true }])) }],
    messages: [{ role: "user", content: c.prompt }],
  });
  const calls = response.content.flatMap((b) => (b.type === "mcp_tool_use" ? [{ name: b.name, input: b.input }] : []));
  const errors = response.content.filter((b) => b.type === "mcp_tool_result" && b.is_error).length;
  const pass = scoreCall(c, calls[0], widgetOf).tool && errors === 0;
  part2.push({ c, calls, errors, pass });
  console.log(`${c.id} ${pass ? "pass" : "FAIL"}  connector: ${calls.map((x) => x.name).join(", ") || "no tool"}${errors ? `, ${errors} tool error(s)` : ""}`);
}

// ----------------------------------------------------------- results

const yes = (b: boolean) => (b ? "yes" : "**no**");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const date = new Date().toISOString().slice(0, 10);
const passed1 = part1.filter((r) => r.score.pass).length;
const passed2 = part2.filter((r) => r.pass).length;
const lines = [
  `# Tool-choice eval, ${date}`,
  "",
  `Model \`${MODEL}\`, staging server ${stagingUrl}, ${tools.length} tools.`,
  "",
  `- Part 1, choice only: **${passed1} of ${part1.length}** passed.`,
  `- Part 2, through the MCP connector (read-only tools only): **${passed2} of ${part2.length}** passed.`,
  "",
  "## Part 1: which tool the model chose first",
  "",
  "| Case | Role | Request | Expected | Chosen | Tool | Arguments | Screen | Pass |",
  "|---|---|---|---|---|---|---|---|---|",
  ...part1.map(
    (r) =>
      `| ${r.c.id} | ${r.c.role} | ${cell(r.c.prompt)} | ${r.c.expected.tool} | ${cell(r.outcome)}${r.call ? ` \`${cell(JSON.stringify(r.call.input))}\`` : ""} | ${yes(r.score.tool)} | ${yes(r.score.arguments)} | ${yes(r.score.widget)} | ${yes(r.score.pass)} |`,
  ),
  "",
  "## Part 2: through the MCP connector",
  "",
  "| Case | Request | Tools called, in order | Tool errors | Pass |",
  "|---|---|---|---|---|",
  ...part2.map((r) => `| ${r.c.id} | ${cell(r.c.prompt)} | ${r.calls.map((x) => x.name).join(", ") || "none"} | ${r.errors} | ${yes(r.pass)} |`),
  "",
];
await mkdir("evals/results", { recursive: true });
await writeFile(`evals/results/automated-${date}.md`, lines.join("\n"));
// The same totals as data, for the release gate (scripts/release-gate.ts).
await writeFile(
  `evals/results/automated-${date}.json`,
  JSON.stringify({ date, model: MODEL, server: stagingUrl, part1: { passed: passed1, of: part1.length }, part2: { passed: passed2, of: part2.length } }, null, 2) + "\n",
);
console.log(`\nPart 1: ${passed1}/${part1.length}. Part 2: ${passed2}/${part2.length}. Written to evals/results/automated-${date}.md`);
