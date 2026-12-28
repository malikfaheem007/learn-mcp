import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext, Tier } from "./tenant";
import { inSpan } from "./observability";
import { logFailure } from "./tool-result";

// The one place the server opens a database connection, and the tenant
// router (TENANCY.md). Tools call forTenant and never import the driver
// themselves, so how we connect, which database a company's data is in and
// how the company is set on a connection all live in this file only. No tool
// knows whether its company is on the shared or the dedicated tier.

// The driver's client type, so tools can type their parameter without
// importing pg.
export type Db = Client;

// The Hyperdrive binding of the shared database: every company on the shared
// tier, and the tenants table that says who isn't.
export const SHARED_DATABASE = "HYPERDRIVE";

// A dedicated company's binding: HYPERDRIVE_<NAME>, the same shape the
// tenants table's CHECK allows.
const DEDICATED_DATABASE = /^HYPERDRIVE_[A-Z0-9_]{1,40}$/;

// How long one statement may run before Postgres stops it, so a slow query
// fails with a clear message instead of holding the call open (lesson 19.17).
const STATEMENT_TIMEOUT = "5s";

// Where one company's business data lives.
export interface Placement {
  readonly tier: Tier;
  // The Worker binding of its Hyperdrive config.
  readonly database: string;
}

// The connection string of a Hyperdrive binding. A dedicated company whose
// binding is missing gets a clear error, never the shared database: falling
// back would write an enterprise customer's rows into the shared tables.
function connectionStringFor(database: string): string {
  if (database !== SHARED_DATABASE && !DEDICATED_DATABASE.test(database)) {
    throw new Error(`"${database}" is not a database binding name`);
  }
  // The binding is looked up by name, because each dedicated company adds its
  // own binding to cloudflare.config.ts. Only names checked above reach this line.
  const binding = (env as unknown as Record<string, unknown>)[database];
  if (!binding || typeof binding !== "object" || typeof (binding as Hyperdrive).connectionString !== "string") {
    throw new Error(`This company's database (${database}) isn't connected to the server. Ask your Stockroom contact to check its setup.`);
  }
  return (binding as Hyperdrive).connectionString;
}

// Runs `work` on one database, in one transaction, as one company, and always
// closes the connection:
//
//   BEGIN [READ ONLY]
//   set_config('app.tenant_id', <the company>, true)
//   ...the work's queries...
//   COMMIT  (or ROLLBACK if anything failed)
//
// The `true` in set_config makes the setting LOCAL: it ends with the
// transaction. Hyperdrive hands this same database connection to other
// requests afterwards, so a setting that outlived the transaction would let
// the next request run as this company (book lesson 19.9). The company goes
// in as a parameter ($1), never pasted into the SQL.
//
// Step 20 adds the one other thing a transaction may name: the Stripe
// session or subscription the billing webhook is looking up (billingCompanyOf,
// below). The tenant is then '', which matches no company.
interface TransactionSettings {
  readonly tenant: string;
  readonly stripeSession?: string;
  readonly stripeSubscription?: string;
}

async function inTransaction<T>(
  connectionString: string,
  orgId: string | TransactionSettings,
  work: (db: Db) => Promise<T>,
  write: boolean,
): Promise<T> {
  const settings: TransactionSettings = typeof orgId === "string" ? { tenant: orgId } : orgId;
  // A new client per call: Hyperdrive does the pooling, close to Neon, so
  // opening one here is cheap and nothing is kept in the Worker between
  // requests (book lesson 17.4).
  const client = new Client({ connectionString, connectionTimeoutMillis: 5_000 });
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
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.stripe_session', $2, true),
                set_config('app.stripe_subscription', $3, true), set_config('statement_timeout', $4, true)`,
        [settings.tenant, settings.stripeSession ?? "", settings.stripeSubscription ?? "", STATEMENT_TIMEOUT],
      );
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

// Which database holds a company's data, read from the tenants table in the
// shared database once per request (src/tenant.ts calls it). It runs with the
// company set, so row-level security lets it see that company's row only. No
// row means the company is on the shared tier, as every company starts.
export async function placementOf(orgId: string): Promise<Placement> {
  const row = await inTransaction(
    connectionStringFor(SHARED_DATABASE),
    orgId,
    async (db) =>
      (await db.query<{ tier: Tier; database_binding: string | null }>(
        "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
        [orgId],
      )).rows[0],
    false,
  );
  if (!row || row.tier === "shared") return { tier: "shared", database: SHARED_DATABASE };
  // The table's CHECK makes sure a dedicated row names its binding.
  return { tier: "dedicated", database: row.database_binding! };
}

// Runs `work` for the caller's company, on that company's database. Tools
// call this and nothing else: the company and its database both come from the
// request's tenant context (src/tenant.ts), never from a tool's input, so a
// tool runs the same code whichever tier its company is on.
//
// Reads are READ ONLY unless the tool asks to write, so a read tool can't
// change data even by mistake. Every query still filters on org_id itself;
// row-level security makes the database check the same thing a second time,
// in the shared database and in every dedicated one.
export async function forTenant<T>(
  ctx: Pick<TenantContext, "orgId" | "database">,
  work: (db: Db) => Promise<T>,
  { write = false }: { write?: boolean } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forTenant needs the company from the verified token");
  const started = Date.now();
  let outcome = "error";
  try {
    // A span per transaction (src/observability.ts): in the trace view it
    // shows which database a request waited on, and for how long.
    const result = await inSpan("db.transaction", { org: ctx.orgId, database: ctx.database, write }, () =>
      inTransaction(connectionStringFor(ctx.database), ctx.orgId, work, write),
    );
    outcome = "ok";
    return result;
  } finally {
    // One line per transaction: which company, which database, read or
    // write, how it ended and how long it took. Never a query, a value or a
    // row (lesson 19.10). It is how an operator sees, in `cf observability tail` or
    // Workers Logs, which database a company's request reached.
    console.log(
      JSON.stringify({ event: "db.transaction", org: ctx.orgId, database: ctx.database, write, outcome, ms: Date.now() - started }),
    );
  }
}

// ------------------------------------------------------- billing (step 20)

// Runs `work` for one company on the SHARED database, whichever tier the
// company is on: billing records live there, like the tenants table
// (0017_billing.sql). The billing tool passes its tenant context; the Stripe
// webhook passes the company billingCompanyOf found, as the billing-webhook
// service (src/tenant.ts).
export async function forBilling<T>(
  ctx: { readonly orgId: string; readonly actor?: string },
  work: (db: Db) => Promise<T>,
  { write = false }: { write?: boolean } = {},
): Promise<T> {
  if (!ctx.orgId) throw new Error("forBilling needs a company");
  const started = Date.now();
  let outcome = "error";
  try {
    const result = await inSpan("db.transaction", { org: ctx.orgId, database: SHARED_DATABASE, write }, () =>
      inTransaction(connectionStringFor(SHARED_DATABASE), ctx.orgId, work, write),
    );
    outcome = "ok";
    return result;
  } finally {
    console.log(
      JSON.stringify({ event: "db.transaction", org: ctx.orgId, database: SHARED_DATABASE, write, outcome, ms: Date.now() - started, ...(ctx.actor && { actor: ctx.actor }) }),
    );
  }
}

// The Stripe webhook's one lookup: which company a Checkout session (or the
// subscription it started) was made for. It runs with NO company set, so the
// company rule hides every row; the webhook_lookup policy shows only the row
// whose ID this transaction names, read only, and only its org_id comes back.
// null: not a session this server made (or not one it has linked yet).
export async function billingCompanyOf(ref: { session: string } | { subscription: string }): Promise<string | null> {
  const settings: TransactionSettings =
    "session" in ref ? { tenant: "", stripeSession: ref.session } : { tenant: "", stripeSubscription: ref.subscription };
  const rows = await inTransaction(
    connectionStringFor(SHARED_DATABASE),
    settings,
    async (db) =>
      (await db.query<{ org_id: string }>(
        "session" in ref
          ? "SELECT org_id FROM billing_checkout_sessions WHERE session_id = $1"
          : "SELECT org_id FROM billing_checkout_sessions WHERE stripe_subscription_id = $1",
        ["session" in ref ? ref.session : ref.subscription],
      )).rows,
    false,
  );
  return rows[0]?.org_id ?? null;
}
