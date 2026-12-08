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
