import { env } from "cloudflare:workers";
import { Client } from "pg";

// The one place the server opens a database connection. Tools call
// withClient and never import the driver themselves, so how we connect
// (today a connection string, from step 6 Hyperdrive) and how the company is
// set on a connection (step 6) change in this file only.

// The driver's client type, so tools can type their parameter without
// importing pg.
export type Db = Client;

// Opens a connection for one piece of work and always closes it. A Worker
// keeps nothing between requests (book lesson 17.4), so there is no pool
// here; step 6 puts Hyperdrive in front, which pools for us.
//
// Always pass values as parameters ($1, $2, ...), never by building SQL
// strings, so a quote in a customer's name can't change the query.
export async function withClient<T>(work: (db: Db) => Promise<T>): Promise<T> {
  if (!env.DATABASE_URL?.startsWith("postgres")) {
    throw new Error("DATABASE_URL is not set: put the Neon connection string in .dev.vars, or set the Wrangler secret.");
  }
  const client = new Client({ connectionString: env.DATABASE_URL });
  // Without a listener, a connection that drops mid-request is an unhandled
  // error that crashes the whole request. With it, it is logged, and the
  // query that was waiting fails with an error the tool can report.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
