// Gradual rollout and rollback of a deployed Worker (RELEASE.md, sections 5
// and 6). Every change of traffic is one `cf workers deployments create`; the
// code is never rebuilt here.
//
//   node scripts/rollout.ts start --env=production [--percent=10]
//       Uploads the prebuilt output in .cloudflare/output as a new version
//       (tag v<package.json version>, message "commit <sha>") and sends it
//       that share of the traffic; the version live now keeps the rest.
//       CI runs this after my approval. The first release can't use it: with
//       no version live, there is nothing to split with.
//   node scripts/rollout.ts finish --env=production
//       Sends 100% to the newer of the two versions in the current split.
//   node scripts/rollout.ts rollback --env=staging|production
//       Sends 100% to the version that was live before the current one.
//   node scripts/rollout.ts to --version=<id> --env=staging|production
//       Sends 100% to that version (to undo a practice rollback).
//   node scripts/rollout.ts status --env=staging|production
//       Prints the current split and the deployments before it.
//
// Needs a Cloudflare sign-in (CLOUDFLARE_API_TOKEN in CI). Prints only
// version IDs, tags and messages, never a secret.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENVIRONMENTS, isEnvironmentName } from "../environments.ts";

interface Deployment {
  id: string;
  created_on: string;
  annotations?: Record<string, string>;
  versions: { version_id: string; percentage: number }[];
}
interface Version {
  id: string;
  created_on: string;
  annotations?: Record<string, string>;
}

const [command] = process.argv.slice(2);
const flag = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const env = flag("env");
if (!isEnvironmentName(env) || !["start", "finish", "rollback", "to", "status"].includes(command ?? "")) {
  console.error("Usage: node scripts/rollout.ts start|finish|rollback|to|status --env=staging|production [--percent=10] [--version=<id>]");
  process.exit(1);
}
const worker = ENVIRONMENTS[env].worker;

// cf prints a "result_info: ..." line before the JSON body.
// On Windows npx is a .cmd file, which needs a shell; the shell joins the
// arguments, so one with a space (the message) is quoted first.
function cf(args: string[]): string {
  if (process.platform !== "win32") return execFileSync("npx", ["cf", ...args], { encoding: "utf8" });
  const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
  return execFileSync(`npx cf ${quoted.join(" ")}`, { encoding: "utf8", shell: "cmd.exe" });
}
function cfJson<T>(args: string[]): T {
  const out = cf(args);
  const start = out.search(/^[[{]/m);
  if (start < 0) throw new Error(`cf ${args.join(" ")} printed no JSON`);
  return JSON.parse(out.slice(start)) as T;
}

const deployments = () =>
  cfJson<{ deployments: Deployment[] }>(["workers", "deployments", "list", "--worker", worker]).deployments.sort((a, b) =>
    b.created_on.localeCompare(a.created_on),
  );
const versions = () =>
  cfJson<Version[]>(["workers", "versions", "list", "--worker", worker]).sort((a, b) => b.created_on.localeCompare(a.created_on));

function deploy(split: { version_id: string; percentage: number }[], message: string) {
  if (split.reduce((sum, v) => sum + v.percentage, 0) !== 100) throw new Error("the percentages must add up to 100");
  // The JSON goes in a file: quoting it on a Windows command line is fragile.
  const dir = mkdtempSync(join(tmpdir(), "rollout-"));
  try {
    const file = join(dir, "versions.json");
    writeFileSync(file, JSON.stringify(split));
    cf(["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", `@${file}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`${worker}: ${message}`);
  for (const v of split) console.log(`  ${v.version_id}  ${v.percentage}%`);
}

function describe(id: string, all: Version[]) {
  const v = all.find((x) => x.id === id);
  const tag = v?.annotations?.["workers/tag"];
  return `${id}${tag ? ` (${tag})` : ""} ${v?.annotations?.["workers/message"] ?? ""}`.trim();
}

const current = deployments();
const live = current[0];

if (command === "status") {
  const all = versions();
  for (const [i, d] of current.slice(0, 5).entries()) {
    console.log(`${i === 0 ? "now " : "    "}${d.created_on}`);
    for (const v of d.versions) console.log(`      ${v.percentage}%  ${describe(v.version_id, all)}`);
  }
} else if (command === "start") {
  if (!live) throw new Error(`${worker} has no deployment yet: the first release is one full deploy from my machine (RELEASE.md, section 5).`);
  if (live.versions.length !== 1) throw new Error(`${worker} is already split between ${live.versions.length} versions: finish or roll back that rollout first.`);
  const percent = Number(flag("percent") ?? 10);
  if (!Number.isInteger(percent) || percent < 1 || percent > 99) throw new Error("--percent must be a whole number from 1 to 99");
  const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
  const sha = process.env.GITHUB_SHA ?? execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const message = `commit ${sha}`;
  // A version upload doesn't apply Durable Object lifecycle changes; this
  // server's releases add none (RELEASE.md, section 5).
  cf(["workers", "versions", "create", "--prebuilt", "--tag", `v${version}`, "--message", message]);
  const uploaded = versions().find((v) => v.annotations?.["workers/message"] === message);
  if (!uploaded) throw new Error(`the new version for ${message} is not in the version list`);
  const previous = live.versions[0].version_id;
  if (uploaded.id === previous) throw new Error("the uploaded version is the one already live");
  deploy(
    [
      { version_id: uploaded.id, percentage: percent },
      { version_id: previous, percentage: 100 - percent },
    ],
    `v${version} gets ${percent}% of the traffic; watch RELEASE.md section 7, then finish or roll back`,
  );
} else if (command === "finish") {
  if (!live || live.versions.length !== 2) throw new Error(`${worker} is not split between two versions: there is nothing to finish.`);
  const all = versions();
  const created = (id: string) => all.find((v) => v.id === id)?.created_on ?? "";
  const newer = [...live.versions].sort((a, b) => created(b.version_id).localeCompare(created(a.version_id)))[0].version_id;
  deploy([{ version_id: newer, percentage: 100 }], `finished: ${describe(newer, all)} gets all the traffic`);
} else if (command === "rollback") {
  if (!live) throw new Error(`${worker} has no deployment.`);
  const now = new Set(live.versions.map((v) => v.version_id));
  // The newest earlier deployment that ran one version that isn't live now.
  const before = current.slice(1).find((d) => d.versions.length === 1 && !now.has(d.versions[0].version_id));
  if (!before) throw new Error(`${worker} has no earlier version to roll back to.`);
  const target = before.versions[0].version_id;
  deploy([{ version_id: target, percentage: 100 }], `rolled back to ${describe(target, versions())}`);
} else {
  const target = flag("version");
  const all = versions();
  if (!target || !all.some((v) => v.id === target)) throw new Error("--version must be one of this Worker's version IDs (rollout.ts status lists them)");
  deploy([{ version_id: target, percentage: 100 }], `all traffic to ${describe(target, all)}`);
}
