// What the scripts share for working with Cloudflare: this step's own copy of
// the Cloudflare CLI (cf), and each environment's IDs from environments.ts.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ENVIRONMENTS, isEnvironmentName, type EnvironmentName } from "../environments.ts";

const STEP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CF = path.join(STEP_DIR, "node_modules", "cf", "bin", "cf");

// Runs cf directly, without a shell, so nothing in `args` is ever read as a
// shell command.
export function runCf(args: string[]): { ok: boolean; stdout: string; output: string } {
  const run = spawnSync(process.execPath, [CF, ...args], { cwd: STEP_DIR, encoding: "utf8" });
  const stdout = run.stdout ?? "";
  return { ok: run.status === 0, stdout, output: `${stdout}\n${run.stderr ?? ""}`.trim() };
}

// Which deployed environment a script works on (plan.md): the npm script
// passes --env=staging or --env=production, and production is the default.
// The IDs come from environments.ts, which Node can import (the config itself
// imports the Worker, which only runs inside the Workers runtime).
export function targetEnvironment(argv: string[] = process.argv.slice(2)): EnvironmentName {
  const flag = argv.find((a) => a.startsWith("--env="));
  const name = flag ? flag.slice("--env=".length) : "production";
  if (!isEnvironmentName(name)) {
    console.error(`Unknown environment "${name}": use --env=staging or --env=production.`);
    process.exit(1);
  }
  return name;
}

// The script's own arguments, without --env=.
export const scriptArgs = (): string[] => process.argv.slice(2).filter((a) => !a.startsWith("--env="));

// The ID of an environment's Hyperdrive binding, or undefined before it has
// been made.
export function hyperdriveId(binding: string, environment: EnvironmentName = targetEnvironment()): string | undefined {
  const ids: Record<string, string> = ENVIRONMENTS[environment].hyperdrive;
  return ids[binding] || undefined;
}

// The ID of an environment's sign-in database (D1). cf's d1 commands take the
// ID, not the name.
export function authDatabaseId(environment: EnvironmentName = targetEnvironment()): string {
  return ENVIRONMENTS[environment].authDatabase;
}
