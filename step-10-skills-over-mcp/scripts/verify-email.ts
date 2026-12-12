// Marks one user's email address as verified in the sign-in database (D1).
//
//   npm run user:verify-email -- sara@example.com           -> local (wrangler dev)
//   npm run user:verify-email:step-10 -- sara@example.com   -> the deployed D1
//
// Why this exists: this server sends no email, so it can't send the usual
// "click to verify your address" link, and an invitation can only be
// accepted with a VERIFIED address that matches it (src/auth.ts). Running
// this is the operator saying "I have confirmed this person owns this
// address", for example by checking with them on a call. Do it only after
// that check: a verified address is what lets someone join a company.
// TENANCY.md ("Known gaps") records this limit.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DATABASE = "learn-mcp-step-10-auth";
// Strict on purpose: the address is written into the SQL below (wrangler
// d1 execute takes no parameters), so it may hold no quote or space.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

// The npm script puts --local or --remote first, then the address follows.
const args = process.argv.slice(2);
const where = args.find((a) => a === "--local" || a === "--remote");
const email = args.find((a) => !a.startsWith("--"));
if (!email || !EMAIL.test(email) || (where !== "--local" && where !== "--remote")) {
  console.error("Usage: npm run user:verify-email -- <email address>   (or user:verify-email:step-10 for the deployed database)");
  process.exit(1);
}

const sql = `UPDATE user SET emailVerified = 1, updatedAt = '${new Date().toISOString()}' WHERE lower(email) = '${email.toLowerCase()}'`;
const wrangler = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "node_modules", "wrangler", "bin", "wrangler.js");
const run = spawnSync(process.execPath, [wrangler, "d1", "execute", DATABASE, where, "--json", "--command", sql], { encoding: "utf8" });
if (run.status !== 0) {
  console.error(`wrangler d1 execute failed:\n${run.stderr || run.stdout}`);
  process.exit(1);
}
const changes = /"changes"\s*:\s*(\d+)/.exec(run.stdout)?.[1];
if (changes === "0") {
  console.error(`No user has the address ${email} in the ${where === "--remote" ? "deployed" : "local"} database. They must create an account first.`);
  process.exit(1);
}
console.log(`Verified ${email} in the ${where === "--remote" ? "deployed" : "local"} sign-in database. They can now accept invitations sent to that address.`);
