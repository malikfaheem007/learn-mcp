import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext } from "./tenant";
import { logFailure } from "./tool-result";

// The one place the server opens a database connection. Tools call forTenant
// and never import the driver themselves, so how we connect and how the
// company is set on a connection live in this file only.

// The driver's client type, so tools can type their parameter without
// importing pg.
export type Db = Client;

// How long one statement may run before Postgres stops it, so a slow query
// fails with a clear message instead of holding the call open (lesson 19.17).
const STATEMENT_TIMEOUT = "5s";

// Runs `work` for one company, in one transaction, and always closes the
// connection:
//
//   BEGIN [READ ONLY]
//   set_config('app.tenant_id', <the company>, true)
//   ...the tool's queries...
//   COMMIT  (or ROLLBACK if anything failed)
//
// The `true` in set_config makes the setting LOCAL: it ends with the
// transaction. Hyperdrive hands this same database connection to other
// requests afterwards, so a setting that outlived the transaction would let
// the next request run as this company (book lesson 19.9). The company goes
// in as a parameter ($1), never pasted into the SQL.
//
// Reads are READ ONLY unless the tool asks to write, so a read tool can't
// change data even by mistake. Every query still filters on org_id itself;
// row-level security (later in this step) makes the database check the same
// thing a second time.
export async function forTenant<T>(
  // Only the company is needed here: it comes from the request's tenant
  // context (src/tenant.ts), never from a tool's input.
  ctx: Pick<TenantContext, "orgId">,
  work: (db: Db) => Promise<T>,
  { write = false }: { write?: boolean } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs the company from the verified token");

  // A new client per call: Hyperdrive does the pooling, close to Neon, so
  // opening one here is cheap and nothing is kept in the Worker between
  // requests (book lesson 17.4).
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 5_000 });
  // Without a listener, a connection that drops mid-request is an unhandled
  // error that crashes the whole request. With it, it is logged (its kind
  // only, never data: see logFailure), and the waiting query fails with an
  // error the tool can report. Once we have closed the connection ourselves,
  // the Workers socket still reports "socket has been closed": that one is
  // expected, so it isn't logged as a failure.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) logFailure("Postgres connection", error);
  });
  await client.connect();
  try {
    await client.query(write ? "BEGIN" : "BEGIN READ ONLY");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', $2, true)", [
        ctx.orgId,
        STATEMENT_TIMEOUT,
      ]);
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      // Undo everything this call did. If the connection itself is gone the
      // rollback fails too; the original error is the one worth reporting.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  } finally {
    closing = true;
    await client.end();
  }
}
