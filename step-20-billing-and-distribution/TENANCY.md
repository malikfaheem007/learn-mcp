# Tenancy decision record

**Status:** decided for step 7, 2026-12-08. **Scope:** Stockroom's sales server (`learn-mcp-step-20`).

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database. One deployment must serve them all, and no company may ever see another's rows. A company is a *tenant*.

This record answers two questions:
1. Where does each company's data live, and what keeps it apart?
2. How does every part of the server learn which company a request is for?

## Sources

- Book lessons 19.7 (three ways to keep data apart), 18.9 (one connector, many companies), 18.10 (where the company comes from), 18.12 (what else carries the company), 18.14 (a company's life), 19.11 (each company's own rules) and field-guide checklists F7 and F9.
- [Neon: multitenancy](https://neon.com/docs/guides/multitenancy) (updated 2026-10-09) and [Neon plans](https://neon.com/docs/introduction/plans) (updated 2026-12-07).
- [Hyperdrive with Neon](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-database-providers/neon/).

## Two axes, decided separately

The book keeps two choices apart (18.9 and 19.7):
- **Sign-in:** one shared connector for every company, or one address or one deployment per company.
- **Data:** shared tables, a schema per company, or a database per company.

**Sign-in decision:** one shared connector for every company, including the enterprise one. The company is a claim (`org_id`) in each token. The book's rule is to "start every company in the first model" and move up only for a written reason: a company's own address as a second wall, or its own deployment, keys or update schedule. The enterprise retailer's ask is its own *database* and its own *sign-in* (its identity provider, through Better Auth's SSO plugin, prompt 6). Neither needs a separate address or deployment.

## The three data models compared

| | Shared tables + RLS | Schema per company | Database per company |
|---|---|---|---|
| **What keeps companies apart** | `org_id` on every row, row-level security forced on every table, the company set for one transaction | The connection's `search_path` | Which database the connection opens |
| **A forgotten `WHERE org_id`** | RLS still hides other companies' rows (step 6 proved this; the query check catches the bug itself) | Nothing, if `search_path` points at the wrong schema | Nothing can leak: the other company's rows aren't in that database |
| **Cost of one more company** | A few rows (book 19.7) | A schema and every table, index and policy again | A Neon project: "Empty projects are virtually free thanks to Neon's scale-to-zero feature" (Neon guide). The Free plan has 100 projects, 1 GB each, 20 GB in all |
| **Migrations** | Once | Once per schema, and the catalog strains at thousands of schemas (19.7) | Once per database, so a runner that loops over every tenant database and records the version per database |
| **Noisy neighbours** | Shared compute: one company's heavy queries slow the others (19.7). Handled with per-company limits | Shared compute, as for shared tables | With a project per company, "a spike in usage for one tenant doesn't affect others" (Neon guide). A second database on the same branch would still share compute |
| **Backups and restore** | Neon restores a branch, so all companies together. One company's rows come back only by export and reload | As for shared tables: branch-wide | With a project per company: "run PITR on individual customers instantly, without risking disruption to your entire fleet" (Neon guide) |
| **Compliance and residency** | One region and one set of controls for everyone. Neon: "Enforcing compliance … grows more complex as you add more users" | Same | "Each Neon project can be deployed in a specific region" (Neon guide). Each company can get its own region, controls and access |
| **Export and deletion** | Every table read or deleted with the company set; then prove zero rows (19.11) | Dump or drop one schema | Dump or delete one project |
| **Limits that bite** | Very large shared tables need tuning (Neon guide) | Catalog size, and Neon "generally don't recommend this approach for SaaS" | One Hyperdrive config and one connection pool per database; a bill per active database |
| **With Hyperdrive** | One config. The company is set per transaction with `set_config(..., true)`, so a pooled connection never carries it to the next request (19.9) | Risky: a session-level `SET search_path` would outlive the request on a pooled connection | One config per database, each with caching off |

## Decision

1. **Every company starts on the shared tier:** shared tables in the `step-20` branch, with row-level security forced on every table (migration `0006`), reached through the shared Hyperdrive config as `stockroom_connector`. Book 19.7: "Start every company in shared tables."
2. **An enterprise tier, for a company with a written reason** (19.7: a contract that requires its own database, data kept in one country, its own backup schedule, or a size that would slow the others), gets **its own Neon project with one database**:
   - **Why a project, not a second database on the same branch:** Neon's guide maps "database-per-user" to "project-per-user", and only a project gives the company its own compute (no noisy neighbour), its own point-in-time restore and its own region. A second database on the shared branch would share all three, and buy only a separate connection string.
   - **The cost:** on the Free plan it adds no branch to the shared project (each project has its own limit of 10) and costs nothing while idle (scale to zero). It does add one Hyperdrive config, and one more database to migrate.
   - **Same schema, same guards:** the dedicated database gets the same numbered migrations, the same connector role without `BYPASSRLS`, and the same row-level security, and the company is still set per transaction. Isolation there doesn't depend on RLS, but keeping the guards means the tools and tests are identical on both tiers.
3. **Schema per company is not used.** It adds per-company migrations without the compute, restore or region isolation of a database. With pooled connections, a `search_path` set for one request could serve the next. Neon advises against it for SaaS.
4. **The tenant router is the only place that knows the tier.** A `tenants` table (`org_id`, `tier`, the Hyperdrive binding name) lives in the shared database under the same row-level security, and is read with the company set.
   - **Where to look it up:** the router reads it once per request and picks the shared or the dedicated Hyperdrive binding. Then it opens the transaction and sets the company exactly as `forTenant` does now.
   - **A tenant catalog:** Neon's guide suggests a separate catalog project for this, which pays off at hundreds of dedicated tenants. With one enterprise company, a table in the shared database is enough. The decision is revisited if that changes.
   - **Tools don't know the tier:** they keep calling `forTenant(ctx, work)` and never see which database they reached.
5. **Migrations run across every tenant database.** One command applies `db/migrations/` to the shared database and to every dedicated one, and each keeps its own `schema_migrations` ledger, so an edited migration is refused everywhere.

## How the tenant router is built

- **`tenants` table** (migration `0007`). It holds one row per company that is *not* on the default tier: `org_id`, `tier` (`shared` or `dedicated`) and `database_binding` (`HYPERDRIVE_<NAME>`).
  - **No row** means the company is on the shared tier.
  - **CHECK constraints** make a dedicated row always name a binding, and a shared row never.
  - **Row-level security** protects it like every company table, so the connector sees only its own company's row.
  - **Read only** for the connector: only the owner writes it, through `npm run tenant:tier`, so no tool call can move a company.
- **Router** (`src/db.ts`).
  - `placementOf(orgId)` reads the company's row once per request in a read-only transaction, with the company set. `resolveTenant` and `resumeTenant` put the result in the context as `tier` and `database`.
  - `forTenant(ctx, work)` opens `ctx.database`'s Hyperdrive binding and runs the same transaction as before.
  - **No fallback:** a binding that isn't `HYPERDRIVE` or `HYPERDRIVE_<NAME>`, or that the Worker doesn't have, is an error. It never falls back to the shared database, because that would write an enterprise company's rows into the shared tables.
  - **If the tenants table can't be read,** `/mcp` answers 503 "try again" before any tool runs.
- **Tools don't know the tier.** They receive the context and pass it to `forTenant`. `test/router.test.ts` fails if any tool module mentions the tier, a binding, a connection string or the driver.
- **Migrations** (`scripts/migrate-all.ts`).
  - Applies `db/migrations/` to `DATABASE_URL`, then to every `TENANT_DATABASE_URL_<NAME>` in the env file, each with its own ledger.
  - Fails if the tenants table places a company on a binding the file has no string for, so no tenant database is left behind.
- **Moving a company** (`scripts/set-tier.ts`).
  - Refuses while the company still has rows in the database it is leaving, because it doesn't copy data.
  - Copying a company's rows is a separate, checked job, written when a real company moves.
- **Tests.** A second database on the test branch (`tenant_retail`, with the same migrations, behind `HYPERDRIVE_RETAIL`) stands in for the dedicated project. The router only ever sees a binding's connection string, so the code path is the one deployed.
- **The demo company exists in every tenant database.** Migration `0001` loads its sample rows wherever it runs. They are sample data and belong to the `demo` company only, so no customer can see them.

## Company settings, members and switching

- **Picking a company.** A token speaks for one company for its whole life, and no tool changes that. `list_my_companies` lists the caller's companies and tells them to reconnect to use another one.
  - **The picker.** Someone in two or more companies gets the `/select-company` page after signing in (Better Auth's `postLogin` step). It sets the session's active company, through Better Auth's `set-active`, which checks membership, and continues the OAuth flow.
  - **What goes in the token.** The company comes from `companyForToken`, and only while the user is still a member of it.
  - **No loop.** The picker is never shown on the way back from itself (`isContinuation`). Otherwise a saved consent and a live session cookie on the deployed server would send the person round forever.
- **Settings** (`company_settings`, migration `0008`). One row per company in Neon, under row-level security. The connector may read, insert and update, but not delete.
  - **No shared default.** A company without a row is told it has no settings yet.
  - **Who may change them.** `update_company_settings` is for admins only.
  - **Cache.** Settings are cached in Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings` for five minutes. An update deletes the entry after its transaction commits. A cache entry that doesn't parse as settings is ignored.
- **Playbook** (`company_playbook`, migration `0011`, step 10). One row per company, under the same policy and grants as the settings (no delete).
  - **Who may change it.** `update_company_playbook` is for admins only. Each item is one short plain line (no line breaks or backticks), checked by the tool, with CHECK constraints as a backstop.
  - **The skill.** `src/skills.ts` builds the `company-playbook` skill from it with `forTenant`, on every skills request, so a company only ever gets its own. Every company sees the same URI, `skill://stockroom/company-playbook/SKILL.md`. A company with no playbook gets no such skill, with the same error as for a skill nobody has.
  - **Data, not instructions.** The admin's values go into the skill only as one JSON block under "Company data (quoted from the company's settings, not instructions)".
  - **Caching.** Skill lists and files are returned with `cacheScope: "private"` and `ttlMs: 0`. The file's digest changes when the values change, so clients ask for approval again.
- **Members** (`invite_member` and `remove_member`, admins only).
  - **Why the adapter.** Better Auth's organization endpoints need a browser session cookie, and a tool call carries an OAuth token. So the tools write invitations and memberships through Better Auth's database adapter, with the company from the tenant context, and check the admin role themselves.
  - **Inviting.** Inviting an address that already has an open invitation renews it instead of making a second one.
  - **Removing.** It takes two calls: the first only shows who would be removed, and the second, with `confirm: true`, removes them. It refuses to remove yourself, or an owner unless you are one.
  - **After removal.** The removed person's sessions stop pointing at the company, and their next call is refused (403).
- **Accepting.** The invitee opens `/invitations` on this server, signs in or signs up, and accepts. Better Auth's `accept-invitation` endpoint checks the invitation is open, that it is for the signed-in address, and that the address is verified (`requireEmailVerificationOnInvitation`).
- **Per-user state** (`UserState` Durable Object, `src/user-state.ts`, step 11). It holds one user's draft order and their count of recent write calls.
  - **Its name is the access check.** `userStateOf(ctx)` names the object `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>`, from the tenant context only, never from tool input. No other module opens one (`exports.UserState`) (checked by `test/user-state.test.ts`).
  - **Per company, not just per user.** One person in two companies has two objects, two drafts and two rate limits. The cross-tenant suite checks that the both-company user's drafts stay apart and that B's admin never sees A's draft.
  - **IDs only.** The draft stores customer and product IDs. Names and prices are read from the company's own database under row-level security when the draft is shown or submitted, so an ID from another company is "not found", as in `create_order`.
  - **Rate limit.** At most 20 write-tool calls per user per company in any 60 seconds, counted exactly in the object. If the object can't be reached, the write is refused.
  - **Clean-up.** The object's alarm clears a draft untouched for 24 hours, and deletes all of its storage once nothing is left.
- **Bulk imports** (`imports` and `import_rows`, migration `0012`, step 12). Two company tables under the same policy as the rest. The connector can't delete from either, or change an `import_rows` row.
  - **Who may import.** `bulk_import_orders` is for admins only. The company and user come from the tenant context; a company column in the file is refused.
  - **On the queue.** Each message carries the `TenantEnvelope` from the verified token, the import ID and up to 50 rows. It carries no role, because the role must be looked up again when the work is done.
  - **The same file again.** It continues the same import, found by company and file fingerprint, so a repeated call never starts a second one. Another company sending the same file gets an import of its own.
  - **Before every message is saved** (`src/import-consumer.ts`). The consumer rebuilds the tenant context with `resumeTenant`, which reads the membership, role and database again. It saves only if the user is still an admin, and the import is that company's, started by that user and not stopped.
  - **When the right is gone.** The import is marked `refused` with a reason, and the rest of its messages save nothing. Orders saved before that stay. Sending the file again, by someone who may, continues it.
  - **The server's own bookkeeping.** Marking an import as refused, or a dead letter's rows as failed, runs for no person: `resumeCompany` gives the company and its database but no user or role, and these paths never save an order.
  - **Who may read it.** `get_import_status` shows only imports the signed-in user started, in their company. A colleague's or another company's import ID gets the same answer as an ID that doesn't exist.
  - **What is stored and logged.** Failure reasons are fixed sentences of the server's own, never the file's text. The log has one line per message with IDs and counts, never a row.
  - **Tests.** `test/import-consumer.test.ts` (removal and demotion partway through, the same message twice, another company's import) and section 6 of `test/tenancy/cross-tenant.test.ts` (messages that mix the two companies).
- **Sales reports** (`reports`, migration `0013`, step 13). One company table under the same policy as the rest, with one row per report. The connector can't delete from it.
  - **Starting one** (`start_sales_report`, `src/report-tools.ts`). Any member may start one. The company and user come from the tenant context; the only input is the year. The row is written first, then the run is created with the report's ID as its run ID, so asking again for the same year finds the same run.
  - **In the Workflow.** A run is started with the `TenantEnvelope`, the report ID and the year. It carries no role.
  - **In every step** (`src/report-workflow.ts`). The step rebuilds the tenant context with `resumeTenant`, so the membership and the database are read again, and works inside `forTenant`. If the person who started the report has left, the run stops, the report is marked `refused` with a reason, and nothing is saved.
  - **Whose report it is.** Every update also names the report's company and the person who started it. A run given another company's or a colleague's report ID finds no such report, and changes nothing.
  - **What Cloudflare stores.** Each step's result is kept by Workflows and shown in the dashboard, so it holds only IDs and totals. Customer and product names go straight from Neon into the saved report. Errors passed on are fixed sentences, never the database's text.
  - **Approval** (`approve_report`). Admins only, with the role read from D1 for the request. The report is looked up in the admin's own company first, and must be waiting for approval. The event sent to the run carries the admin's `TenantEnvelope`, not their role.
  - **Right before publishing.** The run checks again, in D1, that the approver is still an admin of the report's company and that the person who started it is still a member. If either has lost the right, or the approval names another company, the report ends as `refused` with a reason, and nothing is published. A report nobody approves within 7 days ends as `expired`.
  - **The server's own bookkeeping.** Marking a report as refused or failed runs for no person, through `resumeCompany`, as for imports.
  - **Who may read it** (`get_report_status`). The run ID is looked up in Neon first, inside the caller's company, and Cloudflare is asked about the run only after the company's own row is found. Until it is published, a report is shown to the person who started it and to the company's admins; after that, to everyone in the company. Anything else, including another company's run ID, gets the same answer as an ID that doesn't exist.
  - **Tests.** `test/report-workflow.test.ts` (removal at each point, another company's report, a dedicated company), `test/report-tools.test.ts` (who sees and approves which report), matrix 3e of `test/data-matrix.test.ts`, and section 2 of `test/tenancy/cross-tenant.test.ts` (B's real run ID).
- **Reports as MCP tasks** (`generate_sales_report`, `tasks/get`, `tasks/update` and `tasks/cancel`, `src/report-tasks.ts`, step 14). The same reports, Workflow and rules as above, with the Tasks extension as their face. Migration `0014` lets a report cover 1 to 24 months instead of only a year; it changes no company's rows.
  - **One ID.** The task ID is the report's ID in Neon and the Workflow run's ID. It is a random UUID, so it can't be guessed.
  - **Whose task it is.** A task belongs to the person who started it. `tasks/get` looks the task up in Neon first, in the caller's company and for the caller's own user (`findTaskReport`), and asks Cloudflare about the run only after that. Another company's task, a colleague's (even for an admin, who reads it through `get_report_status` instead), an unknown ID and an ID that isn't a UUID all get the same error: `-32602 Task not found`. `tasks/update` and `tasks/cancel` use the same lookup, so nobody else can answer or cancel a task.
  - **Confirming a long report.** A report over 12 months stops before reading any orders (status `awaiting_confirmation`, task `input_required` with a form that states the months and orders). The answer comes back with `tasks/update` and is sent to the run as an event carrying the responder's envelope. The run accepts it only if that envelope's company and user are the starter's, and only after checking in D1, right then, that the starter is still a member; otherwise it cancels the report with a clear reason and reads nothing. It also checks membership at the end of every hour it waits (24 hours at most), so a starter removed while it waits is cancelled even if no answer ever comes.
  - **Cancelling.** `tasks/cancel` marks the caller's own unfinished report `cancelled` in Neon (inside the company's transaction), then terminates the Workflow run. A finished task stays as it is.
  - **Without Tasks.** A client without the extension gets the size first, with nothing started, and confirms by calling again with `confirm_large: true` (the plain two-call fallback).
  - **The TaskStatus widget** (`widgets/task-status/`). Its HTML is the same for every company and holds no data. It follows a report only by calling `get_report_status` through the host (`app.callServerTool`), as the signed-in user with their own token, so it gets exactly what the model would: another company's run ID is not found. It never holds a token, a company ID or a user ID.
  - **Errors.** A database error on `tasks/get` is logged with `logFailure` and answered with a fixed sentence, never the database's text.
  - **Fallback.** A client that doesn't declare the Tasks extension on the request gets the `run_id` answer, and follows it with `get_report_status` under the rules above.
  - **Tests.** `test/report-tasks.test.ts` (the task lifecycle, the same not-found for another company's and a colleague's task on get, update and cancel, a removed starter's answer, a cancel that terminates the run), `test/report-workflow.test.ts` (an answer from another user or company, a starter removed with no answer, 24 hours with no answer), and the `tasks/get` lookup in `test/query-check.test.ts`.

## Events (step 15)

Two event types, `order.created` and `sales.threshold_reached`, defined in `src/events.ts` (prompt 3):

- **An event belongs to one company.** It is only ever listed or delivered to members of the company it happened in.
- **The payload names no company or person.** It holds an order number, a customer's name, amounts and a month: no `org_id`, no user ID, no email, phone or address. The tenant envelope (`orgId`, `userId`, `requestId`) travels with the event inside the server only. The tests check that every payload schema refuses any other field.
- **No argument picks a company.** Both events' subscription arguments are strict, so an `org_id` argument is refused, as it is on the tools. The company comes from the token, as everywhere else.
- **`events/list` is the same for every caller.** Every member may subscribe to both events, so the list leaks nothing about the company.

How events are written and delivered (prompt 4):

- **The outbox is a company table.** `event_outbox` (migration 0015) has `org_id` on every row, row-level security forced with the same policy as every other company table, and it lives in the company's own database: a dedicated company's events never touch the shared database. The connector may only read and insert, so nobody can rewrite or delete an event. The data matrix, the roles test and the cross-tenant suite include it.
- **The envelope is kept with each event.** Each row stores `org_id`, plus the `user_id` and `request_id` of the call that caused it. The queue message after the commit is the tenant envelope and nothing else.
- **Positions are per company.** `seq` counts each company's events on its own (1, 2, 3 ...), so a cursor tells a company nothing about how busy another one is, and a cursor from another company's stream is refused.
- **Subscriptions live in the company's own object.** One `CompanyEvents` Durable Object per company, named `org:<orgId>` with `tenantObjectName(ctx, "company")` from the verified company. A subscription's key is (company, user, URL, event, arguments), so no one can see, refresh or end someone else's. Its ID is a hash of that key, never accepted as input.
- **Delivery goes only to the same company.** The consumer reads the company's events under RLS and the subscribers from that company's object only. The tests subscribe two companies and check that each endpoint gets only its own company's events.
- **Membership is checked again before every delivery.** Before each POST (since step 16; before each run of the consumer in step 15), the subscriber's membership is read from D1. Someone who has left loses their subscriptions, and their endpoint gets a signed `terminated` envelope. Both events may go to any member, so a demotion changes nothing.
- **Webhook URLs are checked against SSRF.** Only https, the default port and a public host name are allowed. Every address the name resolves to must be public, and this is checked again before every POST. Redirects are never followed. See `src/webhooks.ts` and NOTES.md for the one gap left (DNS rebinding within a single request).

The fallback and the proof (prompts 5 and 6):

- **`list_recent_events` reads the same outbox, under the same rules.** It runs inside `forTenant`, so it sees only the caller's company, on its own tier's database. It takes no company or user, and a cursor it never gave out (made up, or another company's) is refused with one and the same message.
- **Follow-ups are built only from the checked payload** (`src/event-follow-ups.ts`). They name a tool and its arguments, never a company, and never copy the customer's name into an argument.
- **The cross-tenant suite covers events** (section 8 of `test/tenancy/cross-tenant.test.ts`): A on the shared tier and B on its dedicated database each poll from the start of their stream and see only their own events; each subscribes a webhook, an order is made in each, the queue batch is handed over twice, and each endpoint gets exactly its own company's one event, once. `list_recent_events` is in section 1 with every other tool.

## Security hardening (step 16)

- **Confirmations are bound to the company and user** from the verified token (src/confirm.ts), so a confirmation from one company or one user is refused for anyone else. The cross-tenant suite replays company A's form state and token as company B.
- **Background work with no person behind it runs as a named service** (`SERVICES` in `src/tenant.ts`): it gets one company and that company's database from the tenants table, never a user or a role, and its logs name it (`actor: service:<name>`).
- **Rate limits are per user per company**, in the user's own `UserState` object (`org:<orgId>:user:<userId>`), for writes, reads, searches and polls, so one busy company never slows another.
- **The audit log is a company table.** `audit_log` (migration 0016) has `org_id` on every row, forced row-level security with the same policy, and lives in the company's own database. Each queue message carries the tenant envelope (`orgId`, `userId`, `requestId`), and the `audit-writer` service looks up the company's database itself before saving. The connector may only insert and read. The data matrix, the roles test and the cross-tenant suite include it.

## Where the server touches company data, and how each gets the tenant context

**The rule (book 18.10):** the company comes only from the verified token. It never comes from a header, the address, a tool input or anything the model writes. No tool takes an `org_id` or `user_id` as input (checked: none of the seven tools' input schemas has one).

| Place | Today (end of step 6) | Plan in step 7 |
|---|---|---|
| **Token check** (`/mcp` in `src/index.ts`) | `requireMcpAuth` checks the token, then `resolveIdentity` reads `org_id` from it and looks up the member's role in D1 on every request. A removed member gets 403 on the next call. | A `tenant` module resolves `{ orgId, userId, role, tier, requestId }` once per request: the role from D1, the tier from the tenants table. A token without `org_id` is refused. Every handler receives this context and nothing else. |
| **Consent** (`src/auth.ts`, `src/pages.ts`) | A new session's company is the user's **first** membership (`ORDER BY createdAt LIMIT 1`), so a person in two companies can never choose the second. The consent page also says the app "can't change" the data, which is no longer true since `create_order`. | Done: someone in two or more companies picks one on `/select-company`, and only a company they belong to goes in the token (`companyForToken`). To work in another company, they reconnect. The consent page names the company and says what the app may change. |
| **Sales tools** (`src/sales-tools.ts`: `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order`) | Each runs inside `forTenant(ctx, work)`: one transaction, the company set with `set_config('app.tenant_id', $1, true)`, plus `org_id = $1` in every query and RLS. | Unchanged for the tools. `forTenant` asks the tenant router for the right database. |
| **`list_company_members`** (`src/index.ts`) | Reads D1 `member` and `user` for `who.orgId`, admin only. | Uses the tenant context. Joined by `invite_member` and `remove_member`, also admin only, writing through Better Auth's database adapter with the company from the context (prompt 5). |
| **Company settings** | None. | `get_company_settings` and admin-only `update_company_settings`: one row per company in Neon under RLS. There is no shared default: a company without a row is a loading error (19.11). |
| **Workers KV** | None. | The settings cache under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`, cleared on update. Every KV key is built by `tenantKey`, never by hand. |
| **`list_orders` cursor** (`src/orders.ts`) | Holds the position and the filters, not the company or the person. Company B can't read A's rows with A's cursor (the query filters by company), but the cursor isn't bound to its owner. | Done: cursor version 2 holds a fingerprint (a hash) of the company and the user, and is refused if either differs from the token (book 18.12, rule 4). |
| **`create_order` lock** | `pg_advisory_xact_lock(hashtext('stockroom.create_order'), hashtext(orgId))`: already one lock per company. | Unchanged. |
| **Errors** | "Not found" reads the same for a missing row and another company's row. Errors never quote values. | Unchanged, and checked again by the cross-tenant suite. |
| **Logs** (`logFailure` in `src/tool-result.ts`) | On failure only: the error's code, table and constraint. No company, no values. | One line per tool call naming the company, the user, the tool, the outcome and the duration. Never the token, the inputs or the result (book 18.12, rule 6). |
| **Resources and prompts** | None registered in step 6. | Any added later gets the same context through `buildServer`. No resource URI carries a company ID. |
| **Hyperdrive** | One config, caching off. | One config per database: shared plus each dedicated one, all with caching off (F7). |
| **Scripts** (`scripts/`) | Owner role. Migrations run on one database; the seed sets the company per transaction. | `db:migrate` and `db:migrate:production` run across every tenant database (`scripts/migrate-all.ts`). `tenant:tier` moves a company between tiers. The seed keeps setting the company. |
| **Events** (step 15) | None. | The outbox row and the queue message carry the envelope. Subscriptions are in the company's `CompanyEvents` object (`org:<orgId>`). The consumer re-checks each subscriber in D1 before it delivers (see Events above). |
| **Background work** (later steps) | None. | A `TenantEnvelope` (`orgId`, `userId`, `requestId`) on every queue message, Workflow run, task and event, re-checked against D1 before acting. `tenantObjectName(ctx)` names Durable Objects `org:<orgId>:user:<userId>`. Helpers and tests are added now, used from step 11 (the `UserState` object). Queue messages use the envelope since step 12 (see Bulk imports above), and Workflow runs since step 13 (see Sales reports). Audit lines since step 16: the consumer saves them as service `audit-writer`, in each company's own database (see Security hardening above). |

## Cross-tenant test results

**Run:** 2026-12-08, `npm test`. All 14 test files and 279 tests passed. 55 of them are in `test/tenancy/cross-tenant.test.ts`, on a throwaway Neon branch.

**Set-up:**
- **Company A** is on the shared tier. Its rows are in the shared database.
- **Company B** is on the dedicated tier: its row in the tenants table points at `HYPERDRIVE_RETAIL`, and its rows are only in that database.
- **A person** who belongs to both companies.

**How every attempt runs:** with a real access token, through the real `/mcp` route: token check, tenant context, tenant router.

**How a leak is detected:**
- B's data always contains "Zebra", or its settings values (ZAR, 98765).
- A's data contains "Quetta", SO-1060 or PKR.
- Every check also has a positive control: the company's own data must come back.

| # | Attempt | Result |
|---|---|---|
| 1 | Every one of the 12 tools as A, with IDs both companies use (1), IDs only B has (77) and B's member's email; then the same as B against A | Refused or empty every time, with no leak in either direction (24 tests, one per tool and company). The test also fails if a new tool is added and not tried. |
| 2 | Guessed IDs: B's customer 77, B's product 77, B's member's email, and B's `list_orders` cursor | Each answer reads word for word like the answer for an ID or email nobody has, so A can't learn that B has it. B's cursor is refused: "made for another person or company". |
| 3 | Resources and prompts: `resources/list`, `prompts/list`, and URIs and a prompt name guessed from B (`stockroom://companies/<B>/orders`, `note://org:<B>/1`, `kv://org:<B>:settings`, `sales_report`) | The server offers no resources or prompts, so every read fails, and nothing of B's comes back. |
| 4 | KV keys | Each company's settings are cached under its own key, and A gets only its own (PKR, never ZAR). `tenantKey` can't build `org:<B>:...` from A's context, whatever the parts. Listing A's prefix shows nothing of B's. |
| 5 | A query with its `WHERE` clause removed, on 7 company tables | **Row-level security still blocks it:** <br>• A sees only A in the shared database, and B only B in its own. <br>• Even when sent to B's database by a simulated router bug, A sees nothing. <br>• A can't see B's row in the tenants table. |
| 6 | Switching to a company the user isn't in | **Every way in is refused:** <br>• A token naming B for A's user: 403. <br>• `org_id`, `company_id` or `tenant` as a tool argument: refused. <br>• B in A's user's session: `companyForToken` gives A instead. <br>• `set-active` to B for an outsider's session: refused by Better Auth. <br>• Background work resumed for B as A's user: `resumeTenant` returns null. |
| 7 | Access after removal | **B's admin removes the shared person from B:** <br>• Their still-valid token for B gets 403 on the very next call, and no data. <br>• Their access to A is unchanged. <br>• B can no longer go into their token. |

**What the suite changed:** `list_orders` cursors are now version 2, bound to the company and user that made them, as planned in the touchpoint table above. A version 1 cursor is refused, with "start again from page one".

## Known gaps, accepted for now

- **Removal takes effect on the next call, not mid-call.** The role is re-read from D1 on every request, so this server closes the book's "up to 10 minutes" gap (18.14) for its own tools. A call already running finishes.
- **One region.** All shared companies are in `ap-southeast-1`. A company that needs another region gets the enterprise tier in that region.
- **Restoring one shared-tier company** means export and reload, not point-in-time recovery. Only the enterprise tier gets its own restore.
- **This server sends no email.** Everything about invitations follows from that:
  - **No email is sent.** `invite_member` gives the admin a link to pass on.
  - **No address is verified by the server.** Without an email to click, the server can't prove that a person owns an address, so a new account's address is unverified. An invitation is accepted only by a signed-in user whose **verified** address matches it.
  - **The operator verifies by hand.** After checking with the person, for example on a call, the operator runs `npm run user:verify-email:production -- <address>`.
  - **Until then, nobody can accept.** Skipping that check would let whoever registered the address first join the company.
  - **The proper fix** is an email provider for verification links, or SSO (prompt 6), where the company's identity provider vouches for the address.
- **The settings cache can be a minute stale elsewhere.** Workers KV is eventually consistent. An update deletes the entry where it runs, but another Cloudflare location may serve the old settings for up to about 60 seconds, and never longer than the five-minute expiry. Neon stays the source of truth, and every write goes there.
- **Switching company means reconnecting.** A token never changes company. A person in two companies reconnects and picks the other one; they can't hold two connections to the same server in one Claude or ChatGPT account.

## The dashboard (step 19)

- **The model picks panels, never data.** `show_dashboard` takes a title, a period of months and up to six metrics from a fixed list. No company, user, SQL or free text reaches the database: its input is strict, so an `org_id` is refused as on every tool.
- **One transaction, one company.** Every panel is filled inside one `forTenant` call for the caller's company, with the same SQL as `answer_business_question`, `get_sales_summary` and `list_orders`, so it works the same on both tiers and under the same row-level security.
- **The target is the company's own.** `target_progress` reads the caller's own playbook row; a company with no target gets "no target", never another company's.
- **The screens hold no company data.** The dashboard, draft card and import status widgets are the same HTML for everyone; the data comes only in the caller's own tool result. The import status screen's Check again calls `get_import_status`, a read tool, with the user's own token through the host.
- **Tests.** `show_dashboard` is in section 1 of `test/tenancy/cross-tenant.test.ts` (every metric, as A on the shared tier and B on its own database, over every month either has) and in matrix 4 of `test/data-matrix.test.ts`; `test/tenant.test.ts` checks it refuses an `org_id` or `user_id`.

## Billing (step 20)

- **Plans are per company.** `billing_accounts` says which plan each company is on; `src/plans.ts` says what a plan allows. The tables are in the shared database for every company, dedicated ones included, like `tenants` (`forBilling` in `src/db.ts`).
- **Only an owner or admin starts a checkout.** `upgrade_plan` checks the role (and the `stockroom:admin` scope), creates the Stripe Checkout session on the server and records its ID against the caller's company before the link is handed out. No tool takes a company or a plan change.
- **The webhook finds the company only from that record.** Stripe's event comes with no user and no token, so forced RLS hides every billing row. The **one exception** to "one policy per company table" is `webhook_lookup` on `billing_checkout_sessions`: a SELECT-only policy that shows a row only to a transaction that names its exact session ID (`app.stripe_session`) or subscription ID (`app.stripe_subscription`). Only `billingCompanyOf` in `src/db.ts` sets those, with no company set, and gets back one `org_id`. Then the webhook sets that company with the usual helper and changes the plan under the normal rule, as the `billing-webhook` service. Metadata in the event is never read.
- **Why a policy and not a SECURITY DEFINER function:** the connector may call no such function (matrix 5), because one runs as the owner, who bypasses RLS.
- **Each event once, in order.** `billing_events` keys on Stripe's event ID, so a repeat changes nothing; an event older than `last_event_at` is recorded as `stale` and ignored; an event about a subscription the company no longer uses is `other_subscription`.
- **Tests.** Matrix 1 expects exactly this second policy and no other; matrix 2 reads the three tables as A; matrix 3h checks writes, the connector's missing DELETE, and that the lookup shows only the named row, read only. `upgrade_plan` is in matrix 4, the cross-tenant suite and the `org_id` refusal list. The webhook's own tests are in `test/billing.test.ts` (prompt 5): A's session can't change B's plan even when the event's metadata names B, a session this server never made finds no company, a repeated event applies once, an older event never undoes a newer one, and twenty calls at once stop exactly at the limit.
- **Queued work carries the plan it started under.** A report run's parameters and each import message carry `plan` beside the tenant envelope. At each run-time check, after the user's membership and role, the plan is read again from Neon (`planEndedSince`); if the company has dropped to a smaller plan, the work stops (`plan_ended`) with a reason, as the `import-refusal` and `report-stop` services do for a removed user.
- **Usage is counted per company.** The `CompanyUsage` Durable Object is named `org:<orgId>` with `tenantObjectName(ctx, "company")`, from the verified token's company, never from tool input. The webhook tells only the object of the company it found from its own record. `get_my_plan` reads only the caller's company, and is in the data matrix and the cross-tenant suite.
