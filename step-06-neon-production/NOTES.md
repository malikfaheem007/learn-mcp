# Step 06 notes: production data tools on Neon

Live MCP URL: (after deploying) `https://learn-mcp-step-06.mcp-bootcamp-4821.workers.dev/mcp`

## How the server reaches Neon now

```mermaid
flowchart LR
  W["Worker<br/>(forTenant in src/db.ts)"] -->|"HYPERDRIVE binding<br/>no connection string"| H["Hyperdrive<br/>learn-mcp-step-06<br/>pool, caching OFF"]
  H -->|"stockroom_connector<br/>direct host, TLS"| N[("Neon branch step-06")]
  S["scripts/ on my machine<br/>migrate, seed, set password"] -->|"neondb_owner<br/>from .env.step-06"| N
```

| What | Where it lives | Who uses it |
|---|---|---|
| Owner string, step-06-dev | `.env.step-06-dev` (git-ignored) | `npm run db:migrate`, `db:seed`, `db:connector` |
| Owner string, step-06 | `.env.step-06` (git-ignored) | `npm run db:migrate:step-06`, `db:seed:step-06`, `db:connector:step-06` |
| Connector string, step-06 | `.env.step-06` as `CONNECTOR_DATABASE_URL` | only `npm run hyperdrive`, to give it to Hyperdrive |
| Connector string, step-06-dev | `.env` as `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` | `npm run dev` (local Hyperdrive) |
| Hyperdrive config ID | `wrangler.jsonc` | the deployed Worker (not a secret) |

The Worker itself holds no connection string: no `DATABASE_URL` secret, nothing in `.dev.vars`.

## Branches

| Branch | Parent | Used for |
|---|---|---|
| `production` (default) | none | kept empty; each test run branches from it and applies every migration from zero |
| `step-06` | `step-05` | this step's production data, behind Hyperdrive |
| `step-06-dev` | `step-06` | local development (`npm run dev`) |
| `test-run-…` | `production` | one per `npm test`, deleted after the run (and expires after an hour) |

## Two roles

- **`neondb_owner`** owns the tables. Only the scripts in `scripts/` use it: migrations, the seed and setting the connector's password.
- **`stockroom_connector`** is the Worker's role (migration `0005_connector_role.sql`). It can `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the five business tables, and `SELECT` on `staging.flat_sales`. It can't create, alter or drop tables, can't `TRUNCATE`, and can't read the migrations ledger or the 1NF and 2NF tables.
- **Why it's made in SQL:** a role made in the Neon console or API joins `neon_superuser` and gets `BYPASSRLS`, which skips every row-level security policy. A role made in SQL joins nothing and has `NOBYPASSRLS`.
- **What the tests check:** `test/roles.test.ts` checks this on every run. It confirms there's no `BYPASSRLS` and no `neon_superuser` membership, that the grants match an exact list, and that schema changes, `TRUNCATE` and the other tables are refused.
- **No password in git:** the migration makes the role without a password. `npm run db:connector` and `npm run db:connector:step-06` set a random one and write it straight into a git-ignored file. If you run `db:connector:step-06` again, run `npm run hyperdrive -- update` afterwards, because the old password stops working.

## What pooling changes

**Before (step 5):** every tool call opened a brand-new connection from the Worker to Neon, across the internet. Each one paid for a TCP handshake, a TLS handshake and the Postgres sign-in before the first query ran, and Neon counted it as one more connection. Under load, many short calls at once could use up Neon's connection limit, and the database would start refusing new ones.

**Now (step 6):** the Worker connects to Hyperdrive, which runs on Cloudflare's network close to the Worker. Hyperdrive keeps a small pool of already-open, already-signed-in connections to Neon and lends one out for each transaction.
- **Speed:** a tool call skips the slow handshakes to Neon.
- **Load:** Neon sees a few long-lived connections instead of one per call.
- **The trap:** the same database connection serves one request, then another. Anything a request sets *for the session* would still be there for the next request, possibly another company's. That's why `forTenant` sets the company with `set_config('app.tenant_id', $1, true)`: the `true` makes it last only until the end of the transaction. `test/db.test.ts` shows both cases on one connection, `true` (gone after `COMMIT`) and `false` (still set for whoever uses the connection next).

**Neon's own pooler:** Hyperdrive connects to Neon's direct host, not the `-pooler` one. Hyperdrive is already the pool, so a second pool (Neon's PgBouncer) underneath it would only add a hop.

## Why Hyperdrive's query caching is off

With caching on, Hyperdrive remembers the answer to a read query, keyed by the SQL text and its parameters, for up to a minute, and hands it to the next identical query. It doesn't know which company the transaction is set to.
- **Today:** every query passes the company as `$1`, so the cache key would include it.
- **The risk:** once row-level security filters rows by `current_setting('app.tenant_id')` (later in this step), the same SQL with the same parameters gives different rows for different companies. A cache that doesn't see the setting could hand company A's cached rows to company B (book lesson 19.9).
- **Freshness:** a cached read can also be up to a minute stale after `create_order` writes.

So the config is made with `--caching-disabled`. `npx wrangler hyperdrive get <id>` shows `"caching": { "disabled": true }`.

## Lists and summaries (keeping results small)

- **`list_orders`**:
  - Returns one page of orders, newest first: 20 by default, never more than 50.
  - Filters: `from`, `to`, `customer_id` and `product_id`.
  - Returns a `next_cursor` while more orders remain. The first page also says how many orders match in total ("60 match; showing the newest 20").
  - **Why a cursor, not `OFFSET`:** the cursor remembers where the last page ended (its date and `order_id`), and the next page asks for the orders before that point. That's one index read per page (`orders_by_date`), and no order is skipped or shown twice if a new one arrives while someone is paging. With `OFFSET`, the database reads and discards every earlier row, and a new order shifts every later page by one.
  - **The cursor is opaque:** it's base64url JSON with the position and the filters it was made for. A cursor that `list_orders` didn't make, or one reused with different filters, gets a clear error that says how to start again. A cursor is only a position: company B using company A's cursor still sees only B's orders (tested).
- **`get_sales_summary`**:
  - Totals grouped by month, product or customer, built on the same `SALES` CTE as `answer_business_question` (`src/questions.ts`). Both tools apply the company and the period in one place and agree on every figure (tested).
  - It lists at most 25 groups, but its `totals` line always covers the whole period, so the model never mistakes the top 3 for the whole year.
  - Its `customer_id` and `product_id` are what `list_orders` filters by.
- **Size:** the model sees a short text summary plus `structuredContent`. Neither tool can return thousands of rows, and the descriptions tell the model to use the summary, not page through everything, when it needs totals.

## The write tool: create_order

- **Input:** `customer_id`, an optional `order_date` (today, or up to 365 days back) and 1 to 20 lines of `{ product_id, quantity 1..10000 }`, each product once.
  - The schema is `strictObject`, so a field the tool doesn't know, such as a `unit_price` the model invents, is refused, not silently dropped.
  - Rules a schema can't express (a date in the future, the same product twice) get messages that say how to fix the call.
- **One transaction** (`forTenant(..., { write: true })`), the only write transaction in the server:
  1. Take a per-company lock (`pg_advisory_xact_lock`), so two orders placed at once get SO-1061 and SO-1062 instead of colliding.
  2. Find the customer and every product in the caller's company.
  3. Insert the order, then insert its lines with `unit_price = products.list_price` copied at sale time.
  4. Check that every line was written. If any step fails, the whole order is rolled back, and nothing half-written is left behind.
- **Price copied on purpose** (the step 5 design): the order keeps the price it was sold at. A test raises the list price afterwards and checks the old order still shows the old price, while a new order gets the new one.
- **"Not found" reads the same** whether the customer or product doesn't exist or belongs to another company, so an error never reveals another company's rows (lesson 19.10). A test compares the two messages word for word.
- **Annotations:** `readOnlyHint: false`, `destructiveHint: false` (it adds and overwrites nothing) and `idempotentHint: false` (two calls make two orders). That's why the description tells the model to confirm with the user first, and to check `list_orders` before retrying after an error.

## Commands

```text
npm run db:migrate              # migrations -> step-06-dev (owner)
npm run db:migrate:step-06      # migrations -> step-06 (owner)
npm run db:connector            # new connector password, step-06-dev -> .env
npm run db:connector:step-06    # new connector password, step-06 -> .env.step-06
npm run hyperdrive -- create    # once; then put the ID in wrangler.jsonc
npm run hyperdrive -- update    # after db:connector:step-06
```
