// What the scripts share for working with Cloudflare: this step's own copy of
// the Cloudflare CLI (cf), and the IDs written in cloudflare.config.ts.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STEP_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CF = path.join(STEP_DIR, "node_modules", "cf", "bin", "cf");

// Runs cf directly, without a shell, so nothing in `args` is ever read as a
// shell command.
export function runCf(args: string[]): { ok: boolean; stdout: string; output: string } {
  const run = spawnSync(process.execPath, [CF, ...args], { cwd: STEP_DIR, encoding: "utf8" });
  const stdout = run.stdout ?? "";
  return { ok: run.status === 0, stdout, output: `${stdout}\n${run.stderr ?? ""}`.trim() };
}

// The config is read as text: it imports the Worker itself, which only runs
// inside the Workers runtime, so Node can't import it.
export const configText = (): string => readFileSync(path.join(STEP_DIR, "cloudflare.config.ts"), "utf8");

// The ID of a Hyperdrive binding, or undefined before it has been filled in.
export function hyperdriveId(binding: string): string | undefined {
  return new RegExp(`\\b${binding}: bindings\\.hyperdrive\\(\\{\\s*id: "([0-9a-f]{32})"`).exec(configText())?.[1];
}

// The ID of the sign-in database (D1). cf's d1 commands take the ID, not the
// name.
export function authDatabaseId(): string {
  const id = /\bDB: bindings\.d1\(\{.*\bid: "([0-9a-f-]{36})"/.exec(configText())?.[1];
  if (!id) {
    console.error("cloudflare.config.ts has no ID for the DB (D1) binding yet. Create the database first, then put its ID there.");
    process.exit(1);
  }
  return id;
}
