// Used only by Better Auth's CLI on your computer (`npx auth generate`), never
// by the Worker. The CLI can only read a schema through its Kysely adapter,
// which doesn't accept a D1 binding, so this builds the same auth setup on an
// empty in-memory SQLite database. The CLI compares that empty database with
// the plugins we use and writes the SQL for every table they need;
// `npm run auth:migrate` then applies that SQL to D1 as a migration.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./auth";

export const auth = createAuth({
  // Cast: the CLI only reads the schema, so the D1-only calls in auth.ts
  // (the session hook's query) never run here.
  DB: new DatabaseSync(":memory:") as unknown as D1Database,
  BETTER_AUTH_URL: "http://localhost:8787",
  // Not a real secret: the CLI never signs anything.
  BETTER_AUTH_SECRET: "cli-schema-generation-only-not-a-secret",
});
