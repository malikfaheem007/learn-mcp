// Creates or updates a Hyperdrive config for one environment (plan.md): the
// shared one, which pools the Worker's connections to that environment's
// Neon branch, or a dedicated company's.
//
//   npm run hyperdrive:staging -- create   once, then put the printed ID in
//                                          environments.ts (staging)
//   npm run hyperdrive:staging -- update   after `npm run db:connector:staging`
//                                          set a new password for the connector
//
//   npm run hyperdrive:staging -- create RETAIL   a dedicated company's config,
//   npm run hyperdrive:staging -- update RETAIL   learn-mcp-step-18-staging-retail,
//                                                 for the binding HYPERDRIVE_RETAIL
//
// (hyperdrive:production does the same for production, with .env.step-18.)
//
// It reads CONNECTOR_DATABASE_URL (or, for a dedicated company,
// TENANT_CONNECTOR_URL_<NAME>) from the environment's git-ignored env file
// (written by db:connector:<env> or db:connector:retail:<env>) and runs cf directly,
// without a shell, so the password is never typed, pasted or shown. It prints
// only the ID. Run it yourself, in your own terminal: it uses a password.
//
// The choices, all on purpose:
// - The connector role, never the owner: the Worker gets only what it needs.
// - Neon's DIRECT host, not the "-pooler" one: Hyperdrive is the pool, and a
//   second pool (Neon's PgBouncer) under it adds nothing but another hop.
// - Caching disabled: Hyperdrive's cache keys a read by its SQL and
//   parameters, not by the company set with set_config, so with caching on
//   one company could be served another company's cached rows (lesson 19.9).
// - sslmode require: the link from Hyperdrive to Neon is encrypted. (Hyperdrive
//   accepts verify-full only with a CA certificate you upload yourself, so
//   require is what fits a managed database like Neon.)

import { ENVIRONMENTS } from "../environments.ts";
import { hyperdriveId, runCf, scriptArgs, targetEnvironment } from "./cloudflare.ts";
import { CONNECTOR_ROLE } from "./set-connector-password.ts";

// The configs are named after the environment's Worker:
// learn-mcp-step-18-staging, learn-mcp-step-18-staging-retail, ...
const environment = targetEnvironment();
export const HYPERDRIVE_NAME = ENVIRONMENTS[environment].worker;

const [action, tenant] = scriptArgs();
if ((action !== "create" && action !== "update") || (tenant !== undefined && !/^[A-Z0-9_]{1,40}$/.test(tenant))) {
  console.error("Usage: npm run hyperdrive:staging -- create | update [NAME of a dedicated company's database, e.g. RETAIL]   (or hyperdrive:production)");
  process.exit(1);
}
// The shared config, or one dedicated company's.
const binding = tenant ? `HYPERDRIVE_${tenant}` : "HYPERDRIVE";
const configName = tenant ? `${HYPERDRIVE_NAME}-${tenant.toLowerCase().replaceAll("_", "-")}` : HYPERDRIVE_NAME;
const connectorKey = tenant ? `TENANT_CONNECTOR_URL_${tenant}` : "CONNECTOR_DATABASE_URL";
const connector = process.env[connectorKey];
if (!connector?.startsWith("postgres")) {
  const script = tenant ? `db:connector:${tenant.toLowerCase()}:${environment}` : `db:connector:${environment}`;
  console.error(`${connectorKey} is not set in the ${environment} env file: run \`npm run ${script}\` first.`);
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

// The request as one JSON body: cf sets caching only this way, not with a flag.
const body = JSON.stringify({
  name: configName,
  origin: {
    scheme: "postgres",
    host: url.hostname,
    port: Number(url.port || 5432),
    database: url.pathname.slice(1),
    user: CONNECTOR_ROLE,
    password: decodeURIComponent(url.password),
  },
  caching: { disabled: true },
  mtls: { sslmode: "require" },
});

const args = ["hyperdrive"];
if (action === "create") {
  args.push("create");
} else {
  const id = hyperdriveId(binding, environment);
  if (!id) {
    console.error(`No Hyperdrive ID for ${binding} in environments.ts (${environment}) yet: run \`npm run hyperdrive:${environment} -- create${tenant ? ` ${tenant}` : ""}\` first.`);
    process.exit(1);
  }
  args.push("edit", id);
}
const run = runCf([...args, "--body", body]);
// Should cf ever repeat the request, the password must not reach the screen.
const output = run.output.replaceAll(url.password, "***").replaceAll(decodeURIComponent(url.password), "***");
const id = /"id"\s*:\s*"([0-9a-f]{32})"/.exec(output)?.[1];
if (!run.ok || !id) {
  console.error(`cf hyperdrive ${args[1]} failed:\n${output}`);
  process.exit(1);
}
// Read back from the answer, not assumed: with caching on, one company could be
// shown another's rows.
if (!/"disabled"\s*:\s*true/.test(output)) {
  console.error(`Hyperdrive config ${id} was made, but its answer doesn't say that caching is off. Check it before you use it.`);
  process.exit(1);
}
console.log(`Hyperdrive config ${configName} ${action}d: ${id} (caching disabled, sslmode require).`);
if (action === "create") console.log(`Put this ID in environments.ts, under ${environment} > hyperdrive > ${binding}.`);
