// Applies the sign-in tables (migrations/) to this step's D1 database.
//
//   npm run auth:migrate           -> the local database `npm run dev` uses
//   npm run auth:migrate:step-16   -> the one at Cloudflare
//
// cf's d1 commands reach the database at Cloudflare unless they say --local, so
// this script always says which one it means.

import { authDatabaseId, runCf } from "./cloudflare.ts";

const where = process.argv[2];
if (where !== "--local" && where !== "--remote") {
  console.error("Usage: npm run auth:migrate   (or auth:migrate:step-16 for the database at Cloudflare)");
  process.exit(1);
}
const { ok, output } = runCf(["d1", "migrations", "apply", authDatabaseId(), "--dir", "migrations", ...(where === "--local" ? ["--local"] : [])]);
console.log(output);
if (!ok) process.exit(1);
