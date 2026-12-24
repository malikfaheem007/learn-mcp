// npm run smoke:staging / smoke:production: is the deployed Worker answering
// as itself? CI runs it right after each deploy. It signs in as nobody, so it
// reads no data and changes nothing:
// - /mcp without a token must answer 401 and point to this environment's own
//   protected-resource metadata (not another environment's);
// - that metadata must name this environment's /mcp and its own sign-in server;
// - the sign-in server must answer, which it can't without BETTER_AUTH_SECRET.

import { ENVIRONMENTS, isEnvironmentName } from "../environments.ts";

const arg = process.argv.find((a) => a.startsWith("--env="))?.slice("--env=".length) ?? "";
if (!isEnvironmentName(arg)) {
  console.error("Usage: node scripts/smoke-check.ts --env=staging|production");
  process.exit(1);
}
const base = ENVIRONMENTS[arg].url;
const problems: string[] = [];

const mcp = await fetch(`${base}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
const challenge = mcp.headers.get("www-authenticate") ?? "";
if (mcp.status !== 401) problems.push(`/mcp without a token answered ${mcp.status}, not 401`);
if (!challenge.includes(`${base}/.well-known/oauth-protected-resource`)) problems.push("/mcp's 401 doesn't point to this environment's metadata");

const meta = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
const body = (await meta.json().catch(() => ({}))) as { resource?: string; authorization_servers?: string[] };
if (body.resource !== `${base}/mcp`) problems.push(`the metadata names ${body.resource ?? "no resource"}, not ${base}/mcp`);
if (!body.authorization_servers?.includes(`${base}/api/auth`)) problems.push("the metadata doesn't name this environment's sign-in server");

const auth = await fetch(`${base}/.well-known/oauth-authorization-server/api/auth`);
const issuer = ((await auth.json().catch(() => ({}))) as { issuer?: string }).issuer;
if (auth.status !== 200 || issuer !== `${base}/api/auth`) problems.push(`the sign-in server answered ${auth.status} with issuer ${issuer ?? "none"}`);

if (problems.length) {
  for (const p of problems) console.error(process.env.GITHUB_ACTIONS === "true" ? `::error::${arg}: ${p}` : `${arg}: ${p}`);
  process.exit(1);
}
console.log(`${arg} answers as itself at ${base}/mcp.`);
