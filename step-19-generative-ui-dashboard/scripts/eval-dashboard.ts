// npm run eval:dashboard: for each of 20 requests, does the model pick the
// right screen, and for a dashboard the right panels?
//
// The requests are in evals/dashboard-intents.json: twelve that need a
// dashboard (with the panels each needs) and eight that need a simpler screen
// (a chart, the orders table, the order form, the draft card, the import
// status, a report). Scored by evals/dashboard-intents.ts.
//
// Part 1, choice only: the deployed server's tool definitions, each request
// to the Claude API, and the model's FIRST step scored (every tool it calls
// at once). Nothing runs.
//
// Part 2, through the MCP connector: the read-only requests (connector: true)
// with the deployed server attached and only its read-only tools switched on,
// so the API really calls them and a later show_dashboard call (after
// get_company_settings, say) is scored too. Nothing can be written.
//
// Needs, in the git-ignored .dev.vars (the same as `npm run evals`):
//   ANTHROPIC_API_KEY  a Claude API key with credits (a run costs a little)
//   MCP_URL            the deployed server's /mcp URL
//   MCP_ACCESS_TOKEN   a fresh OAuth access token for it
// Optional: EVAL_MODEL (default claude-opus-5-5).
//
//   npm run eval:dashboard              both parts, results in evals/results/
//   npm run eval:dashboard -- --check   checks the case file only: no network, no cost
//
// Without API credits it stops: the same 20 requests are then typed by hand
// into claude.ai and ChatGPT (evals/dashboard-manual-pass.md).

import Anthropic from "@anthropic-ai/sdk";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { DashboardCases, metricsOf, scoreDashboard, type DashboardCase, type DashboardScore, type ToolCall } from "../evals/dashboard-intents.ts";

const MODEL = process.env.EVAL_MODEL ?? "claude-opus-5-5";
const SERVER = "stockroom";

// No more than a client tells the model: the descriptions are what is tested.
const SYSTEM =
  "You are an assistant for a staff member of a company that uses Stockroom, an MCP app for its sales data. Today is 2026-12-28. Use the Stockroom tools to answer.";

const cases = DashboardCases.parse(JSON.parse(await readFile("evals/dashboard-intents.json", "utf8")));

if (process.argv.includes("--check")) {
  const dashboards = cases.filter((c) => c.expected.tool === "show_dashboard" || c.expected.also_ok.includes("show_dashboard")).length;
  console.log(
    `evals/dashboard-intents.json: ${cases.length} cases (${dashboards} want a dashboard), ${cases.filter((c) => c.connector).length} in the connector run. OK.`,
  );
  process.exit(0);
}

const need = (name: string): string => {
  const value = process.env[name];
  if (!value) {
    console.error(
      `${name} is not set in .dev.vars. See the top of scripts/eval-dashboard.ts. Without API credits, do the manual pass (evals/dashboard-manual-pass.md).`,
    );
    process.exit(1);
  }
  return value;
};
const apiKey = need("ANTHROPIC_API_KEY");
const serverUrl = need("MCP_URL");
const token = need("MCP_ACCESS_TOKEN");

// ----------------------------------------------- the deployed server's tools

const mcp = new Client({ name: "stockroom-dashboard-evals", version: "1.0.0" });
await mcp.connect(new StreamableHTTPClientTransport(new URL(serverUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
const { tools } = await mcp.listTools();
await mcp.close();

const widgets = new Map(
  tools.map((t) => [t.name, ((t._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri ?? null) as string | null]),
);
const widgetOf = (tool: string) => widgets.get(tool) ?? null;
const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name);
const apiTools: Anthropic.Tool[] = tools.map((t) => {
  const { $schema: _ignored, ...schema } = t.inputSchema as Record<string, unknown>;
  return { name: t.name, description: t.description ?? "", input_schema: schema as Anthropic.Tool.InputSchema };
});
for (const c of cases) {
  if (!widgets.has(c.expected.tool)) throw new Error(`${c.id}: the deployed server has no tool ${c.expected.tool}`);
}

const anthropic = new Anthropic({ apiKey });

// ------------------------------------------------- part 1: choice only

type Row = { c: DashboardCase; calls: ToolCall[]; score: DashboardScore; outcome: string };
const part1: Row[] = [];
for (const c of cases) {
  const response = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 16000,
    cache_control: { type: "ephemeral" },
    system: SYSTEM,
    tools: apiTools,
    messages: [{ role: "user", content: c.prompt }],
  });
  // Every tool call in this one response is the model's first step.
  const calls = response.content.flatMap((b) => (b.type === "tool_use" ? [{ name: b.name, input: b.input }] : []));
  const outcome = response.stop_reason === "refusal" ? "refused" : calls.length ? calls.map((x) => x.name).join(" + ") : "no tool (answered in text)";
  part1.push({ c, calls, score: scoreDashboard(c, calls, widgetOf, calls.length), outcome });
  console.log(`${c.id} ${part1.at(-1)!.score.pass ? "pass" : "FAIL"}  ${outcome}`);
}

// --------------------------------------------- part 2: the MCP connector

type ConnectorRow = { c: DashboardCase; calls: ToolCall[]; errors: number; score: DashboardScore };
const part2: ConnectorRow[] = [];
for (const c of cases.filter((x) => x.connector)) {
  const response = await anthropic.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["mcp-client-2025-11-20"],
    system: SYSTEM,
    mcp_servers: [{ type: "url", url: serverUrl, name: SERVER, authorization_token: token }],
    tools: [
      {
        type: "mcp_toolset",
        mcp_server_name: SERVER,
        default_config: { enabled: false },
        configs: Object.fromEntries(readOnly.map((n) => [n, { enabled: true }])),
      },
    ],
    messages: [{ role: "user", content: c.prompt }],
  });
  const calls = response.content.flatMap((b) => (b.type === "mcp_tool_use" ? [{ name: b.name, input: b.input }] : []));
  const errors = response.content.filter((b) => b.type === "mcp_tool_result" && b.is_error).length;
  // The first step: the calls made before the first result came back.
  const firstResult = response.content.findIndex((b) => b.type === "mcp_tool_result");
  const firstStep = response.content.slice(0, firstResult === -1 ? undefined : firstResult).filter((b) => b.type === "mcp_tool_use").length;
  const score = scoreDashboard(c, calls, widgetOf, firstStep);
  part2.push({ c, calls, errors, score: { ...score, pass: score.pass && errors === 0 } });
  console.log(`${c.id} ${part2.at(-1)!.score.pass ? "pass" : "FAIL"}  connector: ${calls.map((x) => x.name).join(", ") || "no tool"}`);
}

// ----------------------------------------------------------- results

const yes = (b: boolean | null) => (b === null ? "n/a" : b ? "yes" : "**no**");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const panelsText = (calls: ToolCall[]) => {
  const d = calls.find((x) => x.name === "show_dashboard");
  return d ? metricsOf(d.input).join(", ") : "";
};
const date = new Date().toISOString().slice(0, 10);
const passed1 = part1.filter((r) => r.score.pass).length;
const passed2 = part2.filter((r) => r.score.pass).length;
const lines = [
  `# Dashboard eval, ${date}`,
  "",
  `Model \`${MODEL}\`, deployed server ${serverUrl}, ${tools.length} tools.`,
  "",
  `- Part 1, choice only: **${passed1} of ${part1.length}** passed.`,
  `- Part 2, through the MCP connector (read-only tools only): **${passed2} of ${part2.length}** passed.`,
  "",
  "## Part 1: the first tool",
  "",
  "| Case | Request | Expected | Chosen | Panels asked for | Tool | Screen | Panels | Pass |",
  "|---|---|---|---|---|---|---|---|---|",
  ...part1.map(
    (r) =>
      `| ${r.c.id} | ${cell(r.c.prompt)} | ${r.c.expected.tool} | ${cell(r.outcome)} | ${panelsText(r.calls)} | ${yes(r.score.tool)} | ${yes(r.score.widget)} | ${yes(r.score.panels)} | ${yes(r.score.pass)} |`,
  ),
  "",
  "## Part 2: through the MCP connector",
  "",
  "| Case | Request | Tools called, in order | Panels asked for | Tool errors | Pass |",
  "|---|---|---|---|---|---|",
  ...part2.map(
    (r) =>
      `| ${r.c.id} | ${cell(r.c.prompt)} | ${r.calls.map((x) => x.name).join(", ") || "none"} | ${panelsText(r.calls)} | ${r.errors} | ${yes(r.score.pass)} |`,
  ),
  "",
];
await mkdir("evals/results", { recursive: true });
await writeFile(`evals/results/dashboard-${date}.md`, lines.join("\n"));
console.log(`\nPart 1: ${passed1}/${part1.length}. Part 2: ${passed2}/${part2.length}. Written to evals/results/dashboard-${date}.md`);
