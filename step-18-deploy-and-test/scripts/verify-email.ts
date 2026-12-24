// Marks one user's email address as verified in the sign-in database (D1).
//
//   npm run user:verify-email -- sara@example.com           -> local (npm run dev)
//   npm run user:verify-email:staging -- sara@example.com      -> staging's D1
//   npm run user:verify-email:production -- sara@example.com   -> production's D1
//
// Why this exists: this server sends no email, so it can't send the usual
// "click to verify your address" link, and an invitation can only be
// accepted with a VERIFIED address that matches it (src/auth.ts). Running
// this is the operator saying "I have confirmed this person owns this
// address", for example by checking with them on a call. Do it only after
// that check: a verified address is what lets someone join a company.
// TENANCY.md ("Known gaps") records this limit.

import { authDatabaseId, runCf } from "./cloudflare.ts";

// Strict on purpose: the address is written into the SQL below, so it may hold
// no quote or space.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;

// The npm script puts --local or --remote first, then the address follows.
const args = process.argv.slice(2);
const where = args.find((a) => a === "--local" || a === "--remote");
const email = args.find((a) => !a.startsWith("--"));
if (!email || !EMAIL.test(email) || (where !== "--local" && where !== "--remote")) {
  console.error("Usage: npm run user:verify-email -- <email address>   (or user:verify-email:staging / :production for a deployed database)");
  process.exit(1);
}

const sql = `UPDATE user SET emailVerified = 1, updatedAt = '${new Date().toISOString()}' WHERE lower(email) = '${email.toLowerCase()}'`;
// cf reaches the database at Cloudflare unless told --local.
const run = runCf(["d1", "raw", authDatabaseId(), "--sql", sql, ...(where === "--local" ? ["--local"] : [])]);
if (!run.ok) {
  console.error(`cf d1 raw failed:\n${run.output}`);
  process.exit(1);
}
const changes = /"changes"\s*:\s*(\d+)/.exec(run.stdout)?.[1];
if (changes === "0") {
  console.error(`No user has the address ${email} in the ${where === "--remote" ? "deployed" : "local"} database. They must create an account first.`);
  process.exit(1);
}
console.log(`Verified ${email} in the ${where === "--remote" ? "deployed" : "local"} sign-in database. They can now accept invitations sent to that address.`);
