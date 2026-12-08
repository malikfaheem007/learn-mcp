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
- **The risk:** row-level security filters rows by `current_setting('app.tenant_id')` (see below), so the same SQL with the same parameters gives different rows for different companies. A cache that doesn't see the setting could hand company A's cached rows to company B (book lesson 19.9).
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

## Row-level security: the database checks the company too

Every query still says `org_id = $1`. Row-level security (migration `0006_row_level_security.sql`, book lessons 19.8 and 19.9) makes the database check the same thing a second time, so one forgotten `WHERE` doesn't become a leak.

- **On every table with an `org_id`:** the five business tables and the five `staging` tables get `ENABLE` and `FORCE ROW LEVEL SECURITY`, and one policy, `company_rows`, for every command and every role:
  `USING (org_id = current_setting('app.tenant_id', true))` and the same `WITH CHECK`.
  - `USING` decides which rows a query can see, update or delete. `WITH CHECK` decides which rows it may write.
- **It fails closed:** with no company set, `current_setting(..., true)` is `NULL`, `org_id = NULL` is never true, and every table looks empty. A tool that forgets to set the company gets nothing, not everything.
- **`forTenant` sets the company:** every tool runs its queries inside `forTenant(ctx, work)` (`src/db.ts`). It opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token as a parameter, runs the tool's queries and commits. Tools never open a connection themselves.
- **The owner on Neon:** the prompt expected `FORCE` to apply the policies to the table owner too. On Neon it doesn't: `neondb_owner` is a member of `neon_superuser` and has `BYPASSRLS`, which skips every policy, forced or not. So:
  - The seed (`scripts/seed-my-company.ts`) still sets the company the same way, copying table by table: it sets the demo company, reads its rows, then sets the new company and inserts them. That keeps it correct on a database where the owner has no `BYPASSRLS`.
  - The Worker must never use the owner. It reaches Neon only as `stockroom_connector` through Hyperdrive, and `test/roles.test.ts` checks that the connector has no `BYPASSRLS`.
  - The owner's `BYPASSRLS` is useful in one place: the query check below runs as the owner to take RLS out of the picture on purpose.

### The gaps row-level security leaves (lesson 19.10), and how each is closed

| Gap | How it's closed | Checked by |
|---|---|---|
| A "not found" error that differs for "doesn't exist" and "another company's" tells a caller the row exists | `create_order` and the other tools give one message for both | `test/create-order.test.ts`, matrix 4 |
| A `SECURITY DEFINER` function runs as its owner, who bypasses RLS | None exist, and `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`, so a new one isn't callable by the connector by default | matrix 5 |
| A view that isn't `security_invoker`, or a materialized view, reads with its owner's rights | None the connector can `SELECT` | matrix 5 |
| `TRUNCATE` ignores row-level security and empties every company at once | Revoked from `PUBLIC`, the connector and the owner on every company table | matrix 5, `test/roles.test.ts` |
| Rows in logs and errors | `logFailure` (`src/tool-result.ts`) logs only the error's code, table, column, constraint and routine, never its message or `detail` (which quote values), and tools return their own short messages | matrix 5 |

### The data matrix (lesson 19.12)

`test/data-matrix.test.ts` acts as company A against every table and every tool. Company B has rows with the same IDs as A's (customer 1, product 1, order SO-1001), and every one of B's names contains "Zebra", so a leak shows up as that one word. Every check also has a positive control (A must see its own rows), because an empty answer is also what a broken query looks like.

1. **Policies:** every table with an `org_id` has RLS enabled and forced, and exactly the one policy above. A new table with an `org_id` fails here until it gets the policy.
2. **Reads:** as A, each table shows A's rows and none of B's, even with no `WHERE`. With no company set, each table shows nothing.
3. **Writes:** as A, inserting a row for B and moving A's rows to B are both refused, and updating or deleting B's rows touches nothing. Every write is rolled back.
4. **Tools:** every tool the server lists is called as A (a new tool fails until it's added), including `create_order` with IDs only B has.
5. **Gaps:** the 19.10 table above.

### Planted bugs: which check catches which

Each bug was planted, then `npx vitest run test/data-matrix.test.ts test/query-check.test.ts` was run, and then the bug was removed.

| Planted bug | Data matrix | Query check | What failed |
|---|---|---|---|
| 1. The `orders` policy's `WITH CHECK` is `true` (a temporary migration `0007`) | **Caught** | passes | Matrix 1: the policy's check is `true`, not the rule. Matrix 3: as A, a new order for company B went in. |
| 2. `list_orders` runs its query on a raw connection, outside `forTenant` | **Caught** | passes | Matrix 4: `list_orders` returned "No orders match" for A, because no company was set and RLS hid everything (the positive control). |
| 3. `list_orders` has no `org_id` in its `WHERE` (`WHERE true` in `PAGE_SQL`) | **Not caught**: all 66 tests pass | **Caught** | Query check: 3 `list_orders` calls returned B's "Zebra Traders" order SO-1001. |

- **Why a `WITH CHECK (true)` matters, and not a missing one:** a policy with no `WITH CHECK` at all would still be safe, because PostgreSQL then checks new rows with `USING`. In bug 1, moving A's rows to B with `UPDATE` was still refused, because that `UPDATE` has a `WHERE`, so PostgreSQL also checks the new row against the policy's `USING`. Only the plain `INSERT` got through.
- **Why the matrix can't catch bug 3:** row-level security is a second guard. When a query forgets its own `org_id` filter, RLS still hides B's rows, so every tool answers correctly. The bug stays hidden until the day RLS isn't there for that query: a new table without a policy, a role with `BYPASSRLS`, or a `SECURITY DEFINER` function.
- **The query check** (`test/query-check.test.ts`) catches it. It calls the same functions the tools call (`listOrders`, `runQuestion`, `createOrder`, ...), with the same arguments, as the owner, which has `BYPASSRLS`, inside a transaction that is always rolled back. So each query has only its own `WHERE` to keep B out. It also records every statement and fails if one that touches a company table isn't given A's company as `$1`.
- **Filters matter:** the unfiltered first page of `list_orders` didn't show the leak, because B's single June order isn't among A's 50 newest orders. The leak appeared with filters (customer 1, product 1, June). That's why both checks call each tool with several filters, including IDs both companies have.

| Check | Catches |
|---|---|
| Data matrix | a policy that is missing, not forced or too loose (`WITH CHECK (true)`), a query outside `forTenant`, a tool that leaks or returns nothing |
| Query check | a tool query without its own `org_id` filter, which RLS would otherwise hide |
| `test/roles.test.ts` | a connector with `BYPASSRLS`, extra grants, or `TRUNCATE` |

## Deployed

- **Live `/mcp` URL:** https://learn-mcp-step-06.mcp-bootcamp-4821.workers.dev/mcp
- **Data:** the `step-06` Neon branch, with every migration up to `0006_row_level_security.sql` applied (`npm run db:migrate:step-06`). The Neon project's default branch, `production`, stays empty, because every `npm test` run branches from it and checks it starts from zero.
- **Secrets:** the Worker has one secret, `BETTER_AUTH_SECRET`, generated for production only (not the one in `.dev.vars`) and uploaded with the deploy (`wrangler deploy --secrets-file`) from a temporary file that was deleted straight after. The Worker has no database connection string: its only way to Neon is the `HYPERDRIVE` binding.
- **Checked after the deploy:** `POST /mcp` without a token answers `401`. As the connector on `step-06`, with no company set, `orders` shows 0 rows, and set to the demo company it shows that company's 60 orders and no other company's.

- **Tried in Claude and ChatGPT** (signed in as the same user, so the same company): paging through all 60 orders, the product filter, summaries by month, customer and product, and two new orders, SO-1061 from Claude ([claude.png](claude.png)) and SO-1062 from ChatGPT. ChatGPT's first page started with Claude's SO-1061 ([chatgpt.png](chatgpt.png)), and its revenue total was Claude's earlier total plus that order. Both clients asked before placing an order, and `customer_id` 999 got "Customer 999 not found in your company". On `step-06`, both orders' lines carry the product's list price at the time of sale, and the company has 62 orders.
- **A gap the clients noticed:** no tool shows one order's lines. `list_orders` gives each order's line count, units and total only.

### Seeding my company

My company is created in the step 6 sign-in database (`learn-mcp-step-06-auth`) when I first sign in through Claude. Then:

1. Find its org ID (use the email I signed up with):

   ```bash
   npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = 'you@example.com'"
   ```

2. Copy the demo data into it on the `step-06` branch: `npm run db:seed:step-06 -- <org id>`.

### Did the requests go through Hyperdrive?

- **By design:** the Worker's bindings are `DB` (D1, sign-in only), `HYPERDRIVE` and two auth values. There is no `DATABASE_URL`, so a tool can't reach Neon any other way.
- **The config:** `npx wrangler hyperdrive get 348b4e885440432289daf350e8634f03` shows the `step-06` host, the user `stockroom_connector` and `"caching": { "disabled": true }`.
- **The dashboard:** Cloudflare dashboard, **Storage & databases**, **Hyperdrive**, `learn-mcp-step-06`, **Metrics**. After about eleven tool calls in Claude it showed 60 queries, 17.03 kB of results, 3 ms latency and 0 errors ([hyperdrive-metrics.png](hyperdrive-metrics.png)). That fits the calls: each one sends `BEGIN`, `set_config`, the tool's own one or two queries and `COMMIT`.
- **Neon's side:** `SELECT usename, application_name, count(*) FROM pg_stat_activity WHERE datname = 'neondb' GROUP BY 1, 2` on the `step-06` branch. After trying the tools in Claude, the only connections (apart from the one running the check) were 4 from `stockroom_connector` with `application_name` = `Cloudflare Hyperdrive`: Hyperdrive's pool, reused across tool calls, and none from `neondb_owner`.
- **Live:** `npx wrangler tail learn-mcp-step-06` shows each `/mcp` request while I use the tools.

## Commands

```text
npm run db:migrate              # migrations -> step-06-dev (owner)
npm run db:migrate:step-06      # migrations -> step-06 (owner)
npm run db:connector            # new connector password, step-06-dev -> .env
npm run db:connector:step-06    # new connector password, step-06 -> .env.step-06
npm run hyperdrive -- create    # once; then put the ID in wrangler.jsonc
npm run hyperdrive -- update    # after db:connector:step-06
```
## Reflection

- **What I learned:** Before this step I thought I didn't know how to do this, but now I understand that it is all easy, for example Hyperdrive.
- **What was hard, and how I got past it:** At first I thought the problem was in the connector in claude.ai, but the real cause turned out to be Chrome. I fixed it by turning off "Use secure DNS" in Chrome.
- **What I will learn next on my own:** I will start with step 7, and on my own I will learn about the performance of row-level security.
