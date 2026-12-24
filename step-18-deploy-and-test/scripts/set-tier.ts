// Puts one company on a tier: the only way a company's database changes.
// It writes the company's row in the SHARED database's tenants table, as the
// owner role; the Worker's connector role may only read that table, so no
// tool call can move a company (TENANCY.md).
//
//   npm run tenant:tier -- <org id> dedicated RETAIL   -> HYPERDRIVE_RETAIL
//   npm run tenant:tier -- <org id> shared
//   (tenant:tier:production does the same on the step-18 databases)
//
// The next request from that company goes to the new database. This script
// does NOT copy the company's rows across, so it refuses to move a company
// that still has rows where it is now: copy them first (and check them), or
// pass --leave-data-behind if they really aren't needed.
//
// It reads DATABASE_URL (the shared database) and, for a dedicated tier,
// TENANT_DATABASE_URL_<NAME> from the env file, so a company is never placed
// on a database that `npm run db:migrate` doesn't know about.

import { Client } from "pg";

const ORG_ID = /^[A-Za-z0-9_-]{1,100}$/;
const NAME = /^[A-Z0-9_]{1,40}$/;

function usage(message: string): never {
  console.error(`${message}\nUsage: npm run tenant:tier -- <org id> shared | dedicated <NAME> [--leave-data-behind]`);
  process.exit(1);
}

async function withClient<T>(url: string, work: (db: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// How many business rows the company has in one database.
function rowsOf(url: string, orgId: string): Promise<number> {
  return withClient(url, async (db) => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM customers WHERE org_id = $1) + (SELECT count(*) FROM products WHERE org_id = $1)
             + (SELECT count(*) FROM orders WHERE org_id = $1))::int AS n`,
      [orgId],
    );
    return rows[0]?.n ?? 0;
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const leaveDataBehind = args.includes("--leave-data-behind");
  const [orgId, tier, name] = args.filter((a) => a !== "--leave-data-behind");

  if (!orgId || !ORG_ID.test(orgId)) usage("Give the company's org ID (letters, digits, \"-\" and \"_\").");
  if (tier !== "shared" && tier !== "dedicated") usage('The tier is "shared" or "dedicated".');
  if (tier === "dedicated" && (!name || !NAME.test(name))) usage("A dedicated company needs the NAME of its database, e.g. RETAIL.");
  if (tier === "shared" && name) usage("A shared company has no database name.");

  const sharedUrl = process.env.DATABASE_URL;
  if (!sharedUrl?.startsWith("postgres")) usage("DATABASE_URL (the shared database, owner role) is not set.");
  const binding = tier === "dedicated" ? `HYPERDRIVE_${name}` : null;
  const targetUrl = tier === "dedicated" ? process.env[`TENANT_DATABASE_URL_${name}`] : sharedUrl;
  if (!targetUrl?.startsWith("postgres")) {
    usage(`TENANT_DATABASE_URL_${name} is not set: add the dedicated database's owner string to the env file first.`);
  }

  try {
    // Where the company is now, to say what changes and check what's left.
    const current = await withClient(sharedUrl, async (db) => {
      const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
        "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
        [orgId],
      );
      return rows[0] ?? { tier: "shared", database_binding: null };
    });
    const currentUrl =
      current.tier === "dedicated"
        ? process.env[`TENANT_DATABASE_URL_${current.database_binding!.replace(/^HYPERDRIVE_/, "")}`]
        : sharedUrl;
    if (current.database_binding === binding) {
      console.log(`${orgId} is already on ${binding ?? "the shared tier"}. Nothing to do.`);
      process.exit(0);
    }

    if (currentUrl && !leaveDataBehind) {
      const left = await rowsOf(currentUrl, orgId);
      if (left > 0) {
        console.error(
          `${orgId} still has ${left} customers, products and orders in its current database (${current.database_binding ?? "shared"}). ` +
            "This script doesn't copy them, so after the move the company would no longer see them. Copy them first, or pass --leave-data-behind.",
        );
        process.exit(1);
      }
    }

    await withClient(sharedUrl, async (db) => {
      await db.query("BEGIN");
      // The company this write is for, as every write sets it.
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      if (binding) {
        await db.query(
          `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)
           ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database_binding = EXCLUDED.database_binding, updated_at = now()`,
          [orgId, binding],
        );
      } else {
        // No row is the shared tier.
        await db.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
      }
      await db.query("COMMIT");
    });
    console.log(`${orgId}: ${current.database_binding ?? "shared"} -> ${binding ?? "shared"}. Its next request uses the new database.`);
    if (binding) console.log(`Check that cloudflare.config.ts has the "${binding}" Hyperdrive binding and that the Worker is deployed with it.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
