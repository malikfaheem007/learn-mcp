// Applies the sign-in tables (migrations/) to this step's D1 database.
//
//   npm run auth:migrate              -> the local database `npm run dev` uses
//   npm run auth:migrate:staging      -> staging's, at Cloudflare
//   npm run auth:migrate:production   -> production's, at Cloudflare
//
// cf's d1 commands reach the database at Cloudflare unless they say --local, so
// this script always says which one it means.

import { authDatabaseId, runCf, scriptArgs, targetEnvironment } from "./cloudflare.ts";

const where = scriptArgs()[0];
if (where !== "--local" && where !== "--remote") {
  console.error("Usage: npm run auth:migrate   (or auth:migrate:staging / auth:migrate:production for a database at Cloudflare)");
  process.exit(1);
}
// The local database is the same whichever ID it is given; a remote one is
// the environment's own (environments.ts).
const { ok, output } = runCf(["d1", "migrations", "apply", authDatabaseId(targetEnvironment()), "--dir", "migrations", ...(where === "--local" ? ["--local"] : [])]);
console.log(output);
if (!ok) process.exit(1);
