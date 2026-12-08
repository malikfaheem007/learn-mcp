import { env } from "cloudflare:workers";
import { Client } from "pg";

// The tests' own connection as the OWNER role (neondb_owner) of this run's
// Neon branch, for what the Worker must not be able to do: loading fixtures
// for several companies, reading the migrations ledger, checking roles. The
// tools never use it: they go through forTenant (src/db.ts), which connects
// through the HYPERDRIVE binding as the connector role, exactly as deployed.
//
// The shared database by default; pass env.TEST_DEDICATED_OWNER_DATABASE_URL
// to load a dedicated company's fixtures into its own database.
export async function withOwner<T>(work: (db: Client) => Promise<T>, connectionString = env.TEST_OWNER_DATABASE_URL): Promise<T> {
  const client = new Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

// Puts a company on a tier, as scripts/set-tier.ts does: the owner writes the
// company's row in the SHARED database's tenants table. null = shared.
export async function placeCompany(orgId: string, binding: string | null): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
       ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding, updated_at = now()`,
      [orgId, binding ? "dedicated" : "shared", binding],
    );
    await db.query("COMMIT");
  });
}
