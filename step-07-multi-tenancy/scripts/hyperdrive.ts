// Creates or updates this step's Hyperdrive config, which pools the Worker's
// connections to the step-07 Neon branch.
//
//   npm run hyperdrive -- create   once, then put the printed ID in wrangler.jsonc
//   npm run hyperdrive -- update   after `npm run db:connector:step-07` set a
//                                  new password for the connector role
//
// It reads CONNECTOR_DATABASE_URL from the git-ignored .env.step-07 (written by
// db:connector:step-07) and runs Wrangler directly, without a shell, so the
// password never passes through a shell or a pipe. It prints only the ID.
//
// The choices, all on purpose:
// - The connector role, never the owner: the Worker gets only what it needs.
// - Neon's DIRECT host, not the "-pooler" one: Hyperdrive is the pool, and a
//   second pool (Neon's PgBouncer) under it adds nothing but another hop.
// - --caching-disabled: Hyperdrive's cache keys a read by its SQL and
//   parameters, not by the company set with set_config, so with caching on
//   one company could be served another company's cached rows (lesson 19.9).
// - --sslmode require: the link from Hyperdrive to Neon is encrypted. (Hyperdrive
//   accepts verify-full only with a CA certificate you upload yourself, so
//   require is what fits a managed database like Neon.)

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONNECTOR_ROLE } from "./set-connector-password.ts";

export const HYPERDRIVE_NAME = "learn-mcp-step-07";

const action = process.argv[2];
const connector = process.env.CONNECTOR_DATABASE_URL;
if (action !== "create" && action !== "update") {
  console.error("Usage: npm run hyperdrive -- create | update");
  process.exit(1);
}
if (!connector?.startsWith("postgres")) {
  console.error("CONNECTOR_DATABASE_URL is not set in .env.step-07: run `npm run db:connector:step-07` first.");
  process.exit(1);
}

const url = new URL(connector);
if (decodeURIComponent(url.username) !== CONNECTOR_ROLE) {
  console.error(`CONNECTOR_DATABASE_URL must use the ${CONNECTOR_ROLE} role, not ${url.username}.`);
  process.exit(1);
}
if (url.hostname.includes("-pooler")) {
  console.error("Use Neon's direct host (no -pooler): Hyperdrive does the pooling.");
  process.exit(1);
}
url.search = ""; // sslmode goes in its own flag below

const args = ["hyperdrive"];
if (action === "create") {
  args.push("create", HYPERDRIVE_NAME);
} else {
  // The ID already in wrangler.jsonc (a "hyperdrive" entry with an "id").
  const id = /"hyperdrive"[\s\S]*?"id"\s*:\s*"([0-9a-f]{32})"/.exec(readFileSync("wrangler.jsonc", "utf8"))?.[1];
  if (!id) {
    console.error("No Hyperdrive ID in wrangler.jsonc yet: run `npm run hyperdrive -- create` first.");
    process.exit(1);
  }
  args.push("update", id);
}
args.push("--connection-string", url.toString(), "--caching-disabled", "--sslmode", "require");

// This step's own Wrangler (the package doesn't export its bin file).
const wrangler = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "wrangler", "bin", "wrangler.js");
const run = spawnSync(process.execPath, [wrangler, ...args], { encoding: "utf8" });
// Wrangler's output repeats the origin; show only the ID and any error.
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.replaceAll(url.password, "***");
const id = /"id"\s*:\s*"([0-9a-f]{32})"/.exec(output)?.[1] ?? /\b([0-9a-f]{32})\b/.exec(output)?.[1];
if (run.status !== 0 || !id) {
  console.error(`wrangler hyperdrive ${action} failed:\n${output.trim()}`);
  process.exit(1);
}
console.log(`Hyperdrive config ${HYPERDRIVE_NAME} ${action}d: ${id} (caching disabled, sslmode require).`);
if (action === "create") console.log(`Put this ID in wrangler.jsonc under "hyperdrive".`);
