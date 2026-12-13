import { DurableObject, env } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

// Per-user state (step 11): one UserState Durable Object for each signed-in
// user in each company, holding what must survive between tool calls and be
// exactly right: the user's draft order and their count of recent write
// calls (the rate limit).
//
// Why a Durable Object, and not the places we already have:
// - Not the Worker's memory. The next tool call may reach another copy of the
//   Worker (book lesson 17.4), and the /mcp handler builds a fresh MCP server
//   for every request on purpose (src/index.ts).
// - Not Workers KV. KV can be up to a minute stale, so two quick calls could
//   both read an old count and both get past the limit.
// - Not Neon. A half-built draft isn't a business record, and a counter
//   written on every call would load the database for no reason.
// Every request for one name reaches the same single object, which runs one
// thing at a time, so its reads and writes are strongly consistent.
//
// The object holds state only. It never talks to Neon: names, prices and
// whether a product belongs to the company always come from the database,
// read by the tool under row-level security.

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Each object has its own private SQLite database. The tables are made
    // once per object, before it answers its first call: blockConcurrencyWhile
    // holds every other call until this has finished.
    ctx.blockConcurrencyWhile(async () => {
      // The draft order: at most one row (id is always 1). version goes up on
      // every change, so a submit can tell whether the draft changed while
      // the order was being saved. submitting_since is set while a submit is
      // in progress, so a second submit at the same moment is refused.
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft (
          id               INTEGER PRIMARY KEY CHECK (id = 1),
          customer_id      INTEGER,
          order_date       TEXT,
          version          INTEGER NOT NULL DEFAULT 0,
          updated_at       INTEGER NOT NULL,
          submitting_since INTEGER
        )`);
      // The draft's lines: one row per product, so a product can't be on the
      // draft twice.
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft_lines (
          product_id INTEGER PRIMARY KEY,
          quantity   INTEGER NOT NULL CHECK (quantity > 0)
        )`);
      // When this user's recent write-tool calls happened (milliseconds since
      // 1970), for the per-user rate limit.
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL)`);
    });
  }
}

// The signed-in user's own UserState object.
//
// The name comes ONLY from the tenant context, which the /mcp route built from
// the verified token and the database (src/tenant.ts): "org:<orgId>:user:<userId>".
// It never comes from tool input, because the name IS the access check: a
// name a caller could choose would let them open someone else's draft. And
// the company is part of the name, so the same user ID in two companies (or
// one person in two companies) gets two separate objects.
//
// This is the only place that uses the USER_STATE binding; tools call this
// function (test/user-state.test.ts checks that).
export function userStateOf(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(ctx));
}
