// Creates or updates a Hyperdrive config: the shared one, which pools the
// Worker's connections to the step-10 Neon branch, or a dedicated company's.
//
//   npm run hyperdrive -- create   once, then put the printed ID in wrangler.jsonc
//   npm run hyperdrive -- update   after `npm run db:connector:step-10` set a
//                                  new password for the connector role
//
//   npm run hyperdrive -- create RETAIL   a dedicated company's config,
//   npm run hyperdrive -- update RETAIL   learn-mcp-step-10-retail, for the
//                                         binding HYPERDRIVE_RETAIL
//
// It reads CONNECTOR_DATABASE_URL (or, for a dedicated company,
// TENANT_CONNECTOR_URL_<NAME>) from the git-ignored .env.step-10 (written by
// db:connector:step-10 or db:connector:<name>:step-10) and runs Wrangler directly, without a shell, so the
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

export const HYPERDRIVE_NAME = "learn-mcp-step-10";

const [action, tenant] = process.argv.slice(2);
if ((action !== "create" && action !== "update") || (tenant !== undefined && !/^[A-Z0-9_]{1,40}$/.test(tenant))) {
  console.error("Usage: npm run hyperdrive -- create | update [NAME of a dedicated company's database, e.g. RETAIL]");
  process.exit(1);
}
// The shared config, or one dedicated company's.
const binding = tenant ? `HYPERDRIVE_${tenant}` : "HYPERDRIVE";
const configName = tenant ? `${HYPERDRIVE_NAME}-${tenant.toLowerCase().replaceAll("_", "-")}` : HYPERDRIVE_NAME;
const connectorKey = tenant ? `TENANT_CONNECTOR_URL_${tenant}` : "CONNECTOR_DATABASE_URL";
const connector = process.env[connectorKey];
if (!connector?.startsWith("postgres")) {
  const script = tenant ? `db:connector:${tenant.toLowerCase()}:step-10` : "db:connector:step-10";
  console.error(`${connectorKey} is not set in .env.step-10: run \`npm run ${script}\` first.`);
  process.exit(1);
}

const url = new URL(connector);
if (decodeURIComponent(url.username) !== CONNECTOR_ROLE) {
  console.error(`${connectorKey} must use the ${CONNECTOR_ROLE} role, not ${url.username}.`);
  process.exit(1);
}
if (url.hostname.includes("-pooler")) {
  console.error("Use Neon's direct host (no -pooler): Hyperdrive does the pooling.");
  process.exit(1);
}
url.search = ""; // sslmode goes in its own flag below

const args = ["hyperdrive"];
if (action === "create") {
  args.push("create", configName);
} else {
  // The ID already in wrangler.jsonc: the "hyperdrive" entry for this binding.
  const entries = readFileSync("wrangler.jsonc", "utf8").match(/\{[^{}]*"binding"\s*:\s*"HYPERDRIVE[A-Z0-9_]*"[^{}]*\}/g) ?? [];
  const entry = entries.find((e) => e.includes(`"${binding}"`));
  const id = entry && /"id"\s*:\s*"([0-9a-f]{32})"/.exec(entry)?.[1];
  if (!id) {
    console.error(`No Hyperdrive ID for ${binding} in wrangler.jsonc yet: run \`npm run hyperdrive -- create${tenant ? ` ${tenant}` : ""}\` first.`);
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
console.log(`Hyperdrive config ${configName} ${action}d: ${id} (caching disabled, sslmode require).`);
if (action === "create") console.log(`Put this ID in wrangler.jsonc under "hyperdrive", with the binding "${binding}".`);
