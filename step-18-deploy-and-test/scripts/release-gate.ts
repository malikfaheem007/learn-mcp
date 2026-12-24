// npm run release:gate: may this commit go to production? (step 18, plan.md)
//
// CI runs it after staging is deployed and before the production approval.
// It fails, and so blocks production, if tool choice got worse than
// evals/release-baseline.json. There are two ways to measure it:
//
// 1. Automated, when ANTHROPIC_API_KEY and STAGING_ACCESS_TOKEN are set (CI
//    secrets, or .dev.vars locally): it runs `npm run evals` against staging
//    and compares part 1's pass rate with the baseline.
// 2. By hand, when they are not (no Claude API credits, see NOTES.md): it reads
//    evals/release-pass.json, the totals of the 30 requests typed into
//    claude.ai and ChatGPT against staging (evals/manual-pass.md). It fails if:
//    - the file is missing or not committed;
//    - either client's Final total is below the baseline;
//    - a file that defines what the model sees (tool names, descriptions,
//      schemas) changed in a commit after the one that recorded the pass,
//      because then the pass measured different tools.
//
// It changes nothing: no deploy, no write to staging.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { z } from "zod";
import { ENVIRONMENTS } from "../environments.ts";

const count = z.number().int().min(0);

const Baseline = z.object({
  about: z.string(),
  manual: z.object({ of: z.number().int().positive(), claude: count, chatgpt: count, source: z.string() }),
  // Part 1's pass rate (0 to 1), set after the first automated run.
  automated: z.object({ part1: z.number().min(0).max(1), source: z.string() }).nullable(),
});

const ManualPass = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "date must be YYYY-MM-DD"),
  // The staging Worker version the requests were typed against (Workers >
  // learn-mcp-step-18-staging > Deployments), so the pass can be traced.
  stagingVersion: z.string().min(8),
  of: z.number().int().positive(),
  claude: z.object({ first: count, final: count }),
  chatgpt: z.object({ first: count, final: count }),
  notes: z.string().optional(),
});

const BASELINE_FILE = "evals/release-baseline.json";
const PASS_FILE = "evals/release-pass.json";
const inCi = process.env.GITHUB_ACTIONS === "true";

function fail(message: string): never {
  console.error(inCi ? `::error::${message}` : `BLOCKED: ${message}`);
  process.exit(1);
}

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();

const baseline = Baseline.parse(JSON.parse(readFileSync(BASELINE_FILE, "utf8")));
const cases = (JSON.parse(readFileSync("evals/tool-choice.json", "utf8")) as unknown[]).length;
if (baseline.manual.of !== cases) fail(`${BASELINE_FILE} counts ${baseline.manual.of} requests, but evals/tool-choice.json has ${cases}.`);

const apiKey = process.env.ANTHROPIC_API_KEY;
const token = process.env.STAGING_ACCESS_TOKEN;

if (apiKey && token) {
  // ------------------------------------------------------- 1. automated
  const stagingUrl = process.env.STAGING_MCP_URL || `${ENVIRONMENTS.staging.url}/mcp`;
  console.log(`Running the tool-choice eval against ${stagingUrl}`);
  execFileSync("node", ["scripts/evals.ts"], { stdio: "inherit", env: { ...process.env, STAGING_MCP_URL: stagingUrl } });

  const latest = readdirSync("evals/results").filter((f) => /^automated-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().at(-1);
  if (!latest) fail("npm run evals wrote no results file.");
  const result = JSON.parse(readFileSync(`evals/results/${latest}`, "utf8")) as { part1: { passed: number; of: number } };
  const rate = result.part1.passed / result.part1.of;
  console.log(`Part 1: ${result.part1.passed} of ${result.part1.of} (${(rate * 100).toFixed(0)}%).`);

  if (!baseline.automated) {
    console.log(`No automated baseline yet. This run sets it: put "automated": { "part1": ${rate.toFixed(3)}, "source": "${latest}" } in ${BASELINE_FILE} and commit it.`);
  } else if (rate < baseline.automated.part1) {
    fail(`Tool choice dropped: part 1 passed ${(rate * 100).toFixed(0)}%, the baseline is ${(baseline.automated.part1 * 100).toFixed(0)}% (${baseline.automated.source}).`);
  }
  console.log("Release gate passed (automated eval).");
} else {
  // ---------------------------------------------------------- 2. by hand
  console.log("No ANTHROPIC_API_KEY and STAGING_ACCESS_TOKEN, so the gate reads the manual pass.");
  if (!existsSync(PASS_FILE)) {
    fail(`${PASS_FILE} is missing. Type the 30 requests in evals/manual-pass.md into claude.ai and ChatGPT against staging, write the totals in ${PASS_FILE}, commit and push it.`);
  }
  const pass = ManualPass.parse(JSON.parse(readFileSync(PASS_FILE, "utf8")));
  if (pass.of !== cases) fail(`${PASS_FILE} counts ${pass.of} requests, but evals/tool-choice.json has ${cases}.`);
  for (const client of ["claude", "chatgpt"] as const) {
    if (pass[client].final > pass.of || pass[client].first > pass.of) fail(`${PASS_FILE}: ${client} has more passes than requests.`);
  }

  // The commit that last recorded the pass. Uncommitted, it can't be checked.
  const passCommit = git("log", "-1", "--format=%H", "--", PASS_FILE);
  if (!passCommit) fail(`${PASS_FILE} is not committed yet.`);

  // The files that shape what the model sees: tool registrations, descriptions
  // and schema descriptions, and the requests themselves.
  const toolFiles = [
    ...readdirSync("src")
      .filter((f) => f.endsWith(".ts"))
      .map((f) => `src/${f}`)
      .filter((f) => /registerTool\(|description:|\.describe\(/.test(readFileSync(f, "utf8"))),
    "evals/tool-choice.json",
  ];
  const changedSince = git("log", "--format=%h %s", `${passCommit}..HEAD`, "--", ...toolFiles);
  if (changedSince) {
    fail(
      `The tools changed after the manual pass was recorded (${passCommit.slice(0, 7)}), so it measured different tools. Run the 30 requests again on staging and update ${PASS_FILE}. Commits since: ${changedSince.split("\n").join("; ")}`,
    );
  }

  console.log(`Manual pass of ${pass.date} on staging version ${pass.stagingVersion}:`);
  for (const client of ["claude", "chatgpt"] as const) {
    const now = pass[client].final;
    const before = baseline.manual[client];
    console.log(`  ${client}: ${now} of ${pass.of} (baseline ${before})`);
    if (now < before) fail(`Tool choice dropped in ${client}: ${now} of ${pass.of}, the baseline is ${before} (${baseline.manual.source}).`);
  }
  console.log("Release gate passed (manual pass).");
}
