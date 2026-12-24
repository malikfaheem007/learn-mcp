// Runs the migrations in db/migrations/ on EVERY tenant database: the shared
// one first, then each dedicated company's own database. Every tenant
// database gets the same numbered files, so a tool's SQL works the same
// whichever database its company is in (TENANCY.md).
//
//   npm run db:migrate              -> the dev databases         (.env.step-18-dev)
//   npm run db:migrate:staging      -> the staging ones          (.env.step-18-staging)
//   npm run db:migrate:production   -> the production ones       (.env.step-18)
//
// Which databases: the owner's connection strings in that git-ignored file.
//   DATABASE_URL                 the shared database
//   TENANT_DATABASE_URL_<NAME>   a dedicated company's database, whose Worker
//                                binding is HYPERDRIVE_<NAME>
//                                (for example TENANT_DATABASE_URL_RETAIL and
//                                HYPERDRIVE_RETAIL)
//
// Afterwards it checks the tenants table: a company placed on a dedicated
// database that this file has no string for would never get its migrations,
// so the run fails and names it. It prints hosts, never a password.

import { Client } from "pg";
import { hyperdriveId } from "./cloudflare.ts";
import { migrate } from "./migrate.ts";

const TENANT_KEY = /^TENANT_DATABASE_URL_([A-Z0-9_]{1,40})$/;

interface Target {
  label: string; // "shared" or the binding, e.g. HYPERDRIVE_RETAIL
  url: string;
}

// Every database this env file names, shared first.
function targetsFromEnv(): Target[] {
  const shared = process.env.DATABASE_URL;
  if (!shared?.startsWith("postgres")) {
    throw new Error("DATABASE_URL (the shared database, owner role) is not set: see .env.step-18-dev or .env.step-18.");
  }
  const dedicated = Object.entries(process.env)
    .flatMap(([key, value]) => {
      const name = TENANT_KEY.exec(key)?.[1];
      return name ? [{ label: `HYPERDRIVE_${name}`, url: value ?? "" }] : [];
    })
    .sort((a, b) => a.label.localeCompare(b.label));
  for (const t of dedicated) {
    if (!t.url.startsWith("postgres")) throw new Error(`The string for ${t.label} is not a Postgres connection string.`);
  }
  return [{ label: "shared", url: shared }, ...dedicated];
}

// The dedicated bindings the tenants table uses, read by the owner (who sees
// every company's row).
async function bindingsInUse(sharedUrl: string): Promise<string[]> {
  const client = new Client({ connectionString: sharedUrl });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    const { rows } = await client.query<{ binding: string }>(
      "SELECT DISTINCT database_binding AS binding FROM tenants WHERE tier = 'dedicated' ORDER BY 1",
    );
    return rows.map((r) => r.binding);
  } finally {
    await client.end();
  }
}

const where = (url: string) => `${new URL(url).host}${new URL(url).pathname}`;

if (import.meta.main) {
  let failed = false;
  try {
    const targets = targetsFromEnv();
    for (const target of targets) {
      console.log(`Migrating ${target.label} (${where(target.url)})`);
      try {
        const { applied, skipped } = await migrate(target.url);
        for (const name of applied) console.log(`  applied  ${name}`);
        console.log(`  ${applied.length} applied, ${skipped.length} already applied.`);
      } catch (error) {
        // Carry on with the others, so one broken database doesn't leave the
        // rest behind; the run still fails at the end.
        failed = true;
        console.error(`  FAILED: ${error instanceof Error ? error.message : error}`);
      }
    }

    // Every company placed on a dedicated database must be migrated here.
    const known = new Set(targets.map((t) => t.label));
    const missing = (await bindingsInUse(targets[0]!.url)).filter((binding) => !known.has(binding));
    if (missing.length > 0) {
      failed = true;
      const keys = missing.map((b) => b.replace(/^HYPERDRIVE_/, "TENANT_DATABASE_URL_")).join(", ");
      console.error(`The tenants table places companies on ${missing.join(", ")}, but this file has no string for it: add ${keys}.`);
    }

    // And the deployed Worker needs a binding for each one.
    for (const target of targets.slice(1)) {
      if (!hyperdriveId(target.label)) {
        console.warn(`Note: environments.ts has no ID for the "${target.label}" Hyperdrive binding yet, so the Worker can't reach it.`);
      }
    }
  } catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.message : error);
  }
  if (failed) process.exit(1);
  console.log("Every tenant database is on the same migrations.");
}
