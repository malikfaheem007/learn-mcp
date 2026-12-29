# Step 20 notes: Billing and distribution

**Live server:** https://learn-mcp-step-20.learn-mcp-3.workers.dev/mcp

## Setting up (prompt 1)

Copied from `step-19-generative-ui-dashboard`: code and config only (250 files). These were left behind:

- the step README, notes and screenshots;
- the local secret files;
- step 19's eval results. `evals/dashboard-manual-pass.md` came over with its results table empty.

Every `step-19` name was changed to `step-20`: the Worker, the package (now 1.2.0, with a new "Unreleased: 1.2.0" entry in `CHANGELOG.md`), the server name, the queue and Workflow names, the test client names and the CI file. Comments that say a feature came "(step 19)" were kept, because they record history. Migrations were copied unchanged. The account stays the third one, `learn-mcp-3`, and step 20 deploys one environment, production, like step 19.

**compatibilityDate stays 2026-12-24**, for the same reason as step 19: the Workers runtime pinned in the lockfile refuses any later date.

Step 20's own resources, none shared with an earlier step:

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-20` | made on the first deploy |
| D1 (sign-in data only) | `learn-mcp-step-20-auth` | made; sign-in migrations applied locally and at Cloudflare |
| KV (settings cache) | `learn-mcp-step-20-cache` | made |
| Queues | `learn-mcp-step-20-order-imports`, `-events`, `-audit`, each with a `-dlq` | made |
| Workflow | `learn-mcp-step-20-sales-report` | made on the first deploy |
| Neon, shared database | branch `step-20` of `learn-mcp-2`, from `step-19` | made by Claude through the Neon API; its owner string written straight into `.env.step-20`, never shown |
| Neon, retail company | branch `step-20` of `stockroom-tenant-retail-2`, from `step-19` | made by me in the Neon console; I pasted its owner string into `.env.step-20` myself |
| Connector passwords | `stockroom_connector` on both new branches | new passwords (`npm run db:connector` and `db:connector:retail`); step 19's passwords didn't change |
| Hyperdrive | `learn-mcp-step-20` and `learn-mcp-step-20-retail`, caching off, as `stockroom_connector` | made by me, in my own terminal |

- **Local secrets:** `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` are new random values in the git-ignored `.dev.vars`. Production gets its own at the first deploy.
- **Room left:** with step 20 the third Cloudflare account has 10 of 10 Hyperdrive configs and 5 of 10 D1 databases, and Neon's `learn-mcp-2` has 9 step branches plus room for one throwaway test branch. The capstone (step 21) needs a new Neon project and another account or plan for Hyperdrive.

**CI: one Neon test branch at a time.** Pushing the `step-19-done` tag started the isolation suites of steps 17, 18 and 19 together. Each makes its own throwaway branch in `learn-mcp-2`, so step 17's run failed at once with `BRANCHES_LIMIT_EXCEEDED`. Steps 17, 18, 19 and the new `.github/workflows/step-20-ci.yml` now share one concurrency group, `neon-learn-mcp-2-test-branch`, so their isolation jobs wait for each other. Nothing else in those workflows changed.

- **Migrations:** both step-20 databases already had migrations 0001 to 0016 (`npm run db:migrate`: 0 applied on each).
- **Data:** the branches start with step 19's rows: the step-19 test company's demo data and the older test companies. All of it is fictional. New sign-ups get new companies, because the sign-in database is new.

**Checks after the copy:**

- `npm ci`, the typecheck and the architecture check ("6 rules") passed.
- The unit suite passed: 15 files, 230 tests, the same as step 19.
- The eval files are valid: `npm run evals -- --check` (30 cases), `npm run eval:dashboard -- --check` (20 cases) and `npm run eval:retrieval -- --embedder test --check`.
- `cf build --mode production` built. Before the Hyperdrive IDs were in `environments.ts`, it stopped with "No Hyperdrive ID for HYPERDRIVE", as it should.
- `cf hyperdrive list` shows both new configs as `stockroom_connector` on the step-20 branches, with caching disabled.
- The cross-tenant and cross-user suites were not run on my machine: `learn-mcp-2` had no room for their throwaway branch while step 19's CI was using it. They run in step 20's CI after the push.

**A fix in the copied manual pass sheet.** In step 19's `evals/dashboard-manual-pass.md`, filling in the results by script also wrote some results into the request table above them (the panel or screen column of di-07 and di-10 to di-20). Step 19 is tagged, so I left it as it is. Step 20's copy has the request table as it was first written (commit `ae236ea`).

## Designing the plans (prompt 2)

**What the book asks** (lesson 17.9 and lesson 20.15, "Where does the check of who has paid go?"):

- The server checks the plan on every call, after the token check, never in a skill or a description.
- A company without a plan gets a **tool error with a link to the plans page**, not an HTTP 403, so the model can pass the link on.
- Payment happens outside the AI, on the payment provider's page, which tells the server by webhook.
- Calls made from a screen take the same path as the model's, so they get the same check. A screen holds no checkout and no plan check ("anyone who uses the page can read it", lesson 20.15).

### What it costs to run (official pricing pages, 28 December 2026)

| Service | Free plan | Paid |
| --- | --- | --- |
| Workers | 100,000 requests a day | Workers Paid, $5 a month: 10M requests included, then $0.30 per million |
| Durable Objects | 100,000 requests a day | 1M requests a month included, then $0.15 per million |
| Hyperdrive | 100,000 queries a day | included in Workers Paid |
| Workers AI (`bge-m3`) | 10,000 neurons a day | $0.011 per 1,000 neurons; a search of about 100 tokens costs almost nothing |
| Workflows | 3,000 steps a day | 500,000 steps a month included |
| Neon (Launch) | 100 CU-hours a month | $0.106 per CU-hour, storage $0.35 per GB-month |

The real cost is Neon's compute, not the requests. Neon bills while the database is awake, and it stays awake 5 minutes after a query (at 0.25 CU here).

- **Worst case:** every call arrives alone and wakes the database. One call then costs about 0.0208 CU-hours, about **$0.0022**.
- **Usual case:** calls come in bursts (3 to 10 in one chat), so the real cost is far lower.
- **Fixed cost:** Workers Paid's $5 is shared by every company.

### Three plans (USD, because Stockroom sells abroad)

| | Free | Pro | Team |
| --- | --- | --- | --- |
| Price | $0 | $29 a month | $99 a month |
| Tool calls a month | 500 | 10,000 | 30,000 |
| Report-months a month (`generate_sales_report`, `start_sales_report`) | 0 (reports are paid) | 24 | 120 |
| Import rows a month (`bulk_import_orders`) | 200 | 5,000 | 50,000 |
| Neon cost in the worst case | about $1.10 | about $22 | about $65 |

- Every price is above its plan's worst case, and far above the usual case.
- A report over 12 months uses 12 report-months, because a longer report is more work.
- A dedicated database (its own Neon project) is not in these plans. It is an enterprise deal with its own price, because it has its own compute.
- The month is the calendar month in UTC: counts start again on the 1st. `get_my_plan` and the plans page say so.
- `get_my_plan` is not counted, so a company at its limit can still see its plan.

### The check on every call (prompt 4)

- **Where:** in `guardCalls` (`src/call-guard.ts`), which wraps every tool (step 16), so no tool can skip it and calls from widgets pass through it too.
- **Order:**
  1. the token (already);
  2. **the plan and the company's usage (new)**;
  3. the user's rate limit (already);
  4. the tool;
  5. the audit line (already).
- **Where usage is counted:** a new Durable Object, `CompanyUsage`, named `org:<orgId>` with `tenantObjectName(ctx, "company")`.
  - Its SQLite table is `usage(month, kind, used)`, where `kind` is `calls`, `report_months` or `import_rows`.
  - `spend(kind, units, limit)` checks and counts in one step with no `await` in between.
  - The object runs one call at a time, so twenty calls at once can't pass the limit.
- **Where the plan comes from:**
  - Neon is the record.
  - `CompanyUsage` keeps a copy. The webhook that changes the plan in Neon tells the object straight away.
  - If the object has no plan, or its copy is more than 10 minutes old, the guard reads it from Neon again.
  - Not KV: it can be a minute stale, and a company that just paid shouldn't wait.
- **At the limit:**
  - the tool doesn't run, and the call gets a recoverable tool error: `Plan limit reached (402): you have used 500 of 500 tool calls this month on Free. ...`;
  - an **owner or admin** gets a Stripe Checkout link for the next plan up, created on the server and recorded against the company;
  - a **member** gets the public `/plans` link and is told to ask an owner or admin;
  - the audit line says `plan_limit`.
- **Large work asks first:**
  - a report or import that uses **25% or more** of a monthly limit asks first with a form-mode elicitation, for example "This 12-month report uses 12 of your 24 report-months this month (50%)";
  - it reuses step 16's `confirmFirst` and sealed `requestState` (`src/confirm.ts`), with the two-call fallback for clients without elicitation.

### Payment outside the chat (prompts 3 and 4)

- **Stripe in test mode:** two products, Pro and Team, each with a monthly price (lookup keys `stockroom_pro_monthly` and `stockroom_team_monthly`). `scripts/stripe-setup.ts` makes them. It reads the key from `.dev.vars` and prints no secret.
- **`upgrade_plan`** (`plan: pro | team`):
  - owners and admins only;
  - creates the Checkout session on the server and records its ID against the company in Neon;
  - returns `input_required` with a URL-mode elicitation that opens Stripe Checkout. There is never a form that asks for card details;
  - a client without URL elicitation gets the same link as plain text;
  - only the webhook changes the plan.
- **`POST /stripe/webhook`**, a route of its own beside `/mcp`:
  - It verifies Stripe's signature (HMAC-SHA256 over `t.payload`, 5-minute tolerance) with Web Crypto, and calls Stripe's REST API with `fetch`. No new package.
  - **Events:** `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted` (back to Free).
  - **Finding the company:** only from our own record, never from metadata.
    - `billing_org_for_session(session_id)` and `billing_org_for_subscription(subscription_id)` are `SECURITY DEFINER` functions that return the `org_id` and nothing else. The connector may only `EXECUTE` them.
    - Then the step 6 helper sets the tenant, and the plan changes under row-level security.
  - **Once per event:** `billing_events(event_id PRIMARY KEY)`, `INSERT ... ON CONFLICT DO NOTHING`.
  - **Older events:** one older than `billing_accounts.last_event_at` is ignored.
  - **Identity:** no person is behind a webhook, so it runs as the service identity `billing-webhook` (book lesson 20.14), and the audit log says so.
- **Pages:**
  - `/plans` lists the plans and prices and says how to upgrade. It has no checkout;
  - `/billing/done` and `/billing/cancelled` are where Stripe sends the user back.
- **A cancellation stops queued work:** the report Workflow and the import consumer already re-check the user (`resumeTenant`) at run time. They will also check that the company is still on the plan the work started under, and stop with the reason `plan_ended` if not.

### Data (migration `0017_billing.sql`, in the shared database for every company, like `tenants`)

| Table | Holds |
| --- | --- |
| `billing_accounts` | `org_id` (key), `plan` (`free`, `pro` or `team`), `status`, Stripe customer and subscription IDs, `current_period_end`, `last_event_at` |
| `billing_checkout_sessions` | `session_id` (key), `org_id`, `plan`, `created_by`, `created_at` |
| `billing_events` | `event_id` (key), `org_id`, `type`, `created` |

All three have row-level security forced (`USING` and `WITH CHECK` on `app.tenant_id`). The plan list itself (prices and limits) lives in code, `src/plans.ts`; Neon holds only which plan each company is on.

### Rules first

`ARCHITECTURE.md` rule 4 gets two rows (`STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`, read only in `src/stripe.ts`), and the architecture check gets the matching check. This goes in a commit of its own, before the code it governs.

### For a ChatGPT listing (prompt 6)

A plain setting, `BILLING_LINKS` (`on` or `off`). With `off`, the limits stay the same, but the limit message has no upgrade link and `upgrade_plan` isn't registered, as OpenAI's plugin guidelines (section 5.1) require. Step 20's own server keeps `on`.

## Stripe (prompt 3)

### What was built

- **Rules first:** `ARCHITECTURE.md` rule 4 and `scripts/check-architecture.sh` say the two Stripe secrets are read only in `src/stripe.ts`. This went in its own commit, before the code.
- **Migration `0017_billing.sql`:** `billing_accounts`, `billing_checkout_sessions` and `billing_events`, with forced RLS. The connector may delete nothing, and may change a session only to link its subscription. Applied on both step-20 databases (`npm run db:migrate`: 1 applied, 16 already applied, on each).
- **`src/plans.ts`:** the three plans from prompt 2, and Stripe lookup keys for Pro and Team.
- **`src/stripe.ts`:**
  - creates Checkout sessions through Stripe's REST API with `fetch`, so no new package;
  - checks the `Stripe-Signature` header: HMAC-SHA256 over `t.payload`, at most 5 minutes old, compared in constant time;
  - refuses a live key;
  - `BILLING_API=test` makes a made-up session with no network, for the tests (like `EMBEDDINGS=test`).
- **`upgrade_plan`** (`src/billing-tools.ts`, scope `stockroom:admin`, role owner or admin):
  - creates the session on the server;
  - records its ID against the company in Neon before handing out the link;
  - returns the link as plain text. The URL-mode elicitation comes in prompt 4;
  - refuses a company already on that plan, and a move from one paid plan to another (see the gaps).
- **`POST /stripe/webhook`** (`src/billing.ts`):
  1. Answers 400 for a bad signature or a body that isn't an event. Nothing is read and nothing changes.
  2. Finds the company only from our own record of the session (or the subscription it started). Event metadata is never read.
  3. Then works as that company under RLS, as the service `billing-webhook`: locks the account row, checks the order (`last_event_at`), records the event ID once, and changes the plan.
  4. Returns 500 if the database fails. Nothing was saved, so Stripe's retry is safe.
- **Pages:** `/plans` (public, no checkout), `/billing/done` and `/billing/cancelled`.
- **`npm run stripe:setup`** makes the products and prices, and with `--webhook` the production endpoint. It can be run again safely.

### A change from the prompt 2 design: a policy, not SECURITY DEFINER functions

Prompt 2 planned two `SECURITY DEFINER` functions for the webhook's lookup. Matrix 5 of `test/data-matrix.test.ts` forbids the connector from calling any such function, because it runs as the owner, who bypasses RLS. So the lookup is now a second, **SELECT-only** policy on `billing_checkout_sessions`, `webhook_lookup`:

- It shows a row only to a transaction that names that exact session ID (`app.stripe_session`) or subscription ID (`app.stripe_subscription`).
- Only `billingCompanyOf` in `src/db.ts` sets those settings, with no company set, and it returns only `org_id`.
- An unset setting is NULL or `''`, and the CHECKs keep both IDs from ever being `''`, so a normal transaction sees nothing through it.
- Matrix 1 now expects exactly this one extra policy, and matrix 3h tests that it shows only the named row, read only. `TENANCY.md` ("Billing") records it as the one exception.

### Stripe objects (test mode, account "Stockroom bootcamp"; IDs, not secrets)

| What | ID |
| --- | --- |
| Product and price, Pro ($29 a month, `stockroom_pro_monthly`) | `prod_VtR6CLFIgJBKIY`, `price_1UreEJEEWDPRij26ZxjoOKmG` |
| Product and price, Team ($99 a month, `stockroom_team_monthly`) | `prod_VtR6iYCp1c2sSC`, `price_1UreELEEWDPRij268FH6r3jM` |
| Webhook endpoint, `https://learn-mcp-step-20.learn-mcp-3.workers.dev/stripe/webhook` | `we_1UreELEEWDPRij26blqZYPon` |

- The endpoint listens to `checkout.session.completed`, `customer.subscription.updated` and `customer.subscription.deleted`.
- Its signing secret went straight into `.dev.vars`, without being printed.
- Requests use the Stripe account's default API version. The webhook reads `current_period_end` from either the subscription or its first item, so it works with old and new versions.

### Checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Architecture check | passed, 6 rules (before the code existed it failed, as expected: "no longer finds anything in src/stripe.ts") |
| `npm run test:unit` | 16 files, 240 tests passed, including the new `test/unit/stripe.test.ts` (signature checks and plans, 10 tests) |
| `npm run evals -- --check` | 30 cases OK |
| `npm run stripe:setup` a second time | found both prices, made nothing |
| Local smoke (`cf dev`, step-20 Neon) | `/plans` 200; bad signature 400; GET `/stripe/webhook` 405; signed events for a session and a subscription that aren't ours, one with another company in its metadata, both answered `unknown_session`; `invoice.paid` answered `ignored_type`; a live-mode event answered `ignored_live` |

The integration tests (the data matrix, cross-tenant and tenant tests, updated for the new tables and `upgrade_plan`) need a throwaway Neon branch. They run in CI after the push, because learn-mcp-2 has room for one test branch at a time.

### Known gaps, for now

- **No move between paid plans from the chat.** Pro to Team needs Stripe's billing portal, and a second Checkout would bill twice, so `upgrade_plan` refuses it.
- **A subscription event that arrives before its `checkout.session.completed`** finds no linked subscription yet and is answered `unknown_session`. The completed event sets the plan anyway, and later updates find the link.
- **Two checkouts paid at almost the same time** by two admins would make two subscriptions. The second completed event replaces the first, but the first still bills. The refusal above only covers a company that is already paying.

## Plan checks (prompt 4)

### What was built

- **`CompanyUsage`** (`src/company-usage.ts`): a Durable Object per company, named `org:<orgId>` with `tenantObjectName(ctx, "company")`. It keeps the month's usage (`calls`, `report_months`, `import_rows`) and a copy of the plan in its own SQLite. `spend` checks and counts in one step, so calls at the same moment can't pass the limit together. Months older than 13 are deleted.
- **Every tool call is counted** in `guardCalls` (`src/call-guard.ts`) before the user's rate limit and before the tool runs. At the limit the tool doesn't run and the model gets `Plan limit reached (402): ...` with the plan, the count, the date it starts again and the `/plans` link, which opens in the browser. The audit line says `plan_limit` (migration `0018_audit_plan_limit.sql`). If the usage object can't be reached, the call is refused (fail closed).
- **Not counted:** `get_my_plan` and `upgrade_plan`, so a company at its limit can still see its plan and upgrade.
- **Where the plan comes from:** Neon is the record. The usage object keeps a copy for 10 minutes, then reads Neon again. The webhook tells the object as soon as a plan changes, and an older event never overwrites a newer one there either.
- **`DEFAULT_PLAN`:** the plan of a company that never paid. `free` on the server; `team` in the tests, so the earlier report and import tests still run (Free has no reports).
- **`get_my_plan`** (any member): the plan, its price, its status, this month's usage of each kind, when it starts again, the `/plans` link, and whether the caller may upgrade. Its screen (`widgets/plan-card/`) shows the same with KPI cards. It has no checkout and no link that buys anything.
- **`upgrade_plan`** now returns `input_required` with a **URL-mode elicitation** that opens Stripe Checkout, when the client says it can open URLs. The retry says whether the user opened it (`checkout_opened` or `checkout_not_opened`) and makes no new session. A client without URL elicitation gets the link as plain text, as in prompt 3. The plan still changes only through the webhook. The sealed `requestState` is step 16's, now with a `url` mode.
- **Big work asks first** (`src/usage-gate.ts`): `start_sales_report`, `generate_sales_report` and `bulk_import_orders` count their size (one report-month per month, one row per imported row). Work the plan has no room for is refused before the user is asked anything. Work that uses 25% or more of the monthly limit asks first with step 16's form-mode confirmation (or the two-call token), saying for example "It will use 12 of your company's 24 report-months this month on Pro (50%), leaving 12." The import adds that sentence to the confirmation it already had, so the user is asked once.
- **Refunds:** the same report again, an import of a file already imported, another admin's import, a resumed import, or a failure before the work starts gives the units back.

### Changes from the prompt 2 design

- **The limit message links to the public `/plans` page for everyone,** and tells an owner or admin they can call `upgrade_plan`. A Checkout session is made only when someone asks to upgrade, not for every refused call, so refusals don't fill Stripe and Neon with unused sessions.
- **Every call counts, both halves of a confirmation too.** A confirmed action uses two calls.
- **A long report can ask twice** in a client without forms: once for its size (more than 12 months, step 13) and once for its share of the plan, if it is 25% or more.

### Checks

| Check | Result |
| --- | --- |
| `npx tsc` | passed |
| Architecture check | passed, 6 rules |
| `npm run test:unit` | 17 files, 252 tests passed, including the new `test/unit/usage.test.ts` (usage month, the limit message, the 25% rule) and `plan_limit` in the observability test |
| `npm run evals -- --check` | 30 cases OK |
| `npm run db:migrate` | `0018` applied on the shared step-20 database and on retail's |

The integration tests (`get_my_plan` added to the data matrix, the cross-tenant suite and the `org_id` refusal list; `plan_limit` in the audit test) need a throwaway Neon branch. learn-mcp-2 has room for one, and CI was using it, so they run in CI after the push.

### Known gaps, for now

- **A resumed import after a queue failure isn't counted again.** The first try gave its rows back when the queue refused them, and the resume is treated like the same import.
- ~~A cancelled plan doesn't yet stop queued work.~~ Done in prompt 5 (below).

## Billing tests (prompt 5)

### What was built

- **Queued work stops when the plan ends (`plan_ended`).** A report run's parameters and each import message now carry the plan the work was counted against. At each run-time check, right after the user's membership and role, the plan is read again from Neon (`planEndedSince` in `src/billing.ts`). If the company has dropped to a smaller plan (a cancelled subscription goes back to Free), the report is cancelled and the import refused, with a reason naming the new plan. Runs and messages queued before this change carry no plan and are never stopped for it.
- **`test/billing.test.ts`**, through the real paths: tools through `/mcp`, Stripe events through `POST /stripe/webhook` signed with the test webhook secret, queue batches through the Worker's `queue()` handler, report runs through the local Workflows engine.

| # | Test | What it shows |
| --- | --- | --- |
| 1 | A member tries `upgrade_plan` | `Not allowed (403)`, no link, no session row; the admin of the same company gets one, recorded with their user ID |
| 2 | A's Checkout completes, with `org_id`, `orgId` and `company` set to B in its metadata | A goes to Pro, B's plan and status are exactly as before, and B has no billing event; a later update naming B changes only A |
| 2b | A completed event for a session the server never made, naming B | `unknown_session`, B unchanged |
| 3 | The same event sent twice, one after the other and both at the same moment | `applied` once and `duplicate` once, one row in `billing_events`; a repeated cancellation can't end a plan paid for since |
| 4 | Pro, then Team (newer), then a cancellation created between them arrives last | `stale`; the company stays on Team, in Neon and in its usage object |
| 5 | 20 `list_my_companies` calls at once with 5 calls left on Free | exactly 5 run, 15 get `Plan limit reached (402)` with the `/plans` link, the count ends at 500, `get_my_plan` still works and isn't counted, 15 audit lines say `plan_limit` |
| 6a | A Pro company's report is queued, then the subscription is cancelled | the run ends `cancelled` at its first step, no page read, no summary, reason "plan changed to Free" |
| 6b | A 120-row import: the first message is saved, then the subscription is cancelled | the other two messages are acknowledged, not retried; 50 rows stay, the import is `refused` with the same reason |

### Results

| Run | Result |
| --- | --- |
| `npx tsc`, architecture check | passed, 6 rules |
| `npm run test:unit` | 17 files, 252 tests passed |
| First run: `billing`, `import-consumer`, `report-workflow`, `report-tools`, `report-tasks`, `bulk-import` | 146 passed, 3 failed. All three were my tests' old expectations, not the billing: two listings still expected the report tools' inputs without prompt 4's `confirmation`, and test 5 expected `get_my_plan` to show the usage object's copy (Free) instead of Neon's plan (Team, the tests' default). |
| After fixing those three | `test/billing.test.ts` 9 of 9 passed; the two listing tests passed. Test 5 now counts the `plan_limit` audit lines, because the audit queue writes `audit_log` a moment after the call. |

The full suite and the cross-tenant suites run in CI after the push. learn-mcp-2 has room for one test branch, so I ran these locally only after the prompt 4 CI run had finished (it passed: checks and tenant-isolation).

## Directory submissions (prompt 6)

- **`DISTRIBUTION.md`**: the listing text, Claude's and ChatGPT's checklists filled in against this server (24 and 19 items), the privacy policy and terms drafts, the reviewers' test account and test cases, the screenshot plan, a `plugin.json` and `mcp.json` draft, and the list of what's missing. Read from Claude's submission, review-criteria, directory-vs-custom and authentication pages, OpenAI's submission page and plugin guidelines, the `build-mcp-app` skill's checklist, and the book's F2 checklist and 20.16, on 29 December 2026.
- **`BILLING_LINKS`** (`cloudflare.config.ts`, `on` here): `off` keeps every limit but drops the way to upgrade, for a ChatGPT listing (OpenAI's guidelines 5.1). A refusal then says only what the plan allows, with no link; `get_my_plan` and the plan card show no price; `upgrade_plan` isn't registered. Tested in `test/unit/usage.test.ts`.
- **`test/directory.test.ts`**: every listed tool has a title, `readOnlyHint`, `destructiveHint` and `openWorldHint` as explicit booleans, a unique snake_case name of 64 characters or fewer and a real description, and only `upgrade_plan` mentions a price.

| Check | Result |
| --- | --- |
| `npm run typecheck` | passed |
| Architecture check | passed, 6 rules |
| `npm run test:unit` | 17 files, 254 tests passed (2 new for `BILLING_LINKS`) |
| `test/directory.test.ts` on a throwaway Neon branch | 2 of 2 passed |

**What I learned from the docs that changes the plan:** OpenAI's 5.1 rules out more than the upgrade link. A ChatGPT plugin may not sell digital subscriptions at all, nor show plans or prices, so the ChatGPT listing would be a second Worker with `BILLING_LINKS=off`, where companies that already paid on Stockroom's website use their plan. Both directories want public URLs on a domain that is clearly Stockroom's, which `workers.dev` isn't.

**Still missing before a real submission** (`DISTRIBUTION.md`, section 9): a Stockroom domain, hosted privacy, terms, documentation and support pages, two retention decisions, a data-deletion request path, a complimentary plan for the review company, a logo, screenshots and a demo video (prompt 7), a verified OpenAI developer identity, the ChatGPT Worker, OpenAI's domain-verification route, and Anthropic's answer on whether `upgrade_plan`'s price list counts as promotion.

## Deploy and test (prompt 7)

**The first step-20 deploy (29 December 2026):** `cf deploy --mode production` uploaded version `db3e54a7` to https://learn-mcp-step-20.learn-mcp-3.workers.dev/mcp, on the third account (`learn-mcp-3`). Production got its own new `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY`, made at random by Node. The Stripe test key and the webhook endpoint's signing secret came from `.dev.vars` (checked to be `sk_test_` and `whsec_` without showing them). All four went in a `--secrets-file` that was deleted straight after, so no value is in the repo or the chat. Settings: `BILLING_API=stripe`, `DEFAULT_PLAN=free`, `BILLING_LINKS=on`.

| Check | Result |
| --- | --- |
| `npm run smoke:production` | "production answers as itself" |
| `GET /plans` | 200 |
| `GET /stripe/webhook` | 405 (POST only) |

**My company for the walkthrough:** "Malik Faheem's company" (I am its admin), seeded with `npm run db:seed:production` (11 products, 8 customers, 60 orders). It started on Free, because it had no billing record.

### In Claude (claude.ai)

| Test | What happened |
| --- | --- |
| `get_my_plan` on Free | Plan card: Free, 0 of 500 calls, report-months "Not included", 0 of 200 rows |
| Hitting a limit | "Build the 2025 sales report" was refused: it needs 12 report-months and Free includes none. Nothing ran |
| `upgrade_plan` without the admin scope | 403 `insufficient_scope` naming `stockroom:admin`. Claude showed "Allow additional access to continue" with a **Reconnect** button |
| Step-up | The in-chat **Reconnect** opened nothing: no request reached the Worker after the 403 (Workers Logs). Disconnecting and connecting again in Settings → Connectors did ask for the admin scope: the consent page listed 5 scopes, with "Run the company: …" |
| Upgrade to Pro | `upgrade_plan` opened Stripe Checkout (URL elicitation). I paid with Stripe's test card myself. `/billing/done` said the plan changes in a few seconds |
| The webhook | `checkout.session.completed` arrived once (05:47:28 UTC). `billing_accounts`: plan `pro`, status `active`, with the subscription recorded. `upgrade_plan` itself changed nothing |
| `get_my_plan` on Pro | Pro, active, 10,000 calls / 24 report-months / 5,000 rows |
| A large share of the plan | "Build the 2025 sales report" asked first: "It will use 12 of your company's 24 report-months this month on Pro (50%), leaving 12. … type 12". I typed 12, the report was built, and Claude asked before publishing it |
| `get_my_plan` afterwards | 12 of 24 report-months used (50%). Saved as `claude.png` |

### In ChatGPT

| Test | What happened |
| --- | --- |
| Connecting | Consent showed the 4 first scopes (no admin), as expected: ChatGPT never asks for more |
| `get_my_plan` | The same company's numbers as in Claude: Pro, active, 12 of 24 report-months. The count is per company, not per app. Saved as `chatgpt.png` |
| A large share of the plan | "Build the 2024 sales report" asked to confirm the last 12 report-months (100%) |
| **A fault I found** | My company has no orders in 2024, so the report run stopped with "no orders", yet the 12 report-months stayed counted (24 of 24). Units were given back only when the run never started |

**The fix:** a report run that stops before its report is built now gives its report-months back. The tool passes the charge (units and the month they were counted in) to the run as `charge`, and on every stop before the report is saved (no orders, declined, nobody answered, the starter left, the plan ended, a step that used up its tries) the run calls `refundWorkOnce`. The usage object records each refunded report ID in a `refunds` table, so a step that runs twice refunds once. A built report keeps its units, because the work was done. New billing test 7: a report for a year with no orders refunds its 12 report-months, and a second refund of the same report gives nothing. The plan card also showed "29 a month" without the dollar sign; it now shows "$29 a month".

**Not fixed yet (imports):** an import refused at its run-time check (the plan ended, or the admin was removed) keeps the rows it was charged for but didn't import. The same idea (a refund per import ID) would fix it.

**Claude's Reconnect button:** it didn't open the consent page for me. Connecting again from Settings → Connectors is the way that worked, and it is what I would tell a client's admin.

**Screenshots:** `claude-limit.png` (Free refuses the 2025 report: it needs 12 report-months and Free includes none), `claude.png` (get_my_plan on Pro after the test-mode upgrade, 12 of 24 used), `chatgpt.png` (get_my_plan on Pro in ChatGPT, the same count) and `chatgpt-limit.png` (the 2023 report blocked at 24 of 24).

**The second deploy (29 December 2026):** version `a2361341` carries the refund fix and the "$29 a month" card. Secrets and settings stayed as they were. `npm run smoke:production` passed and `/plans` answers 200. Checks before it: typecheck, the architecture check (6 rules), 254 unit tests, 10 billing tests and 69 report tests (one report test failed once on a network error reaching Neon and passed when run again).

## Reflection

- **What I learned:** the plan is checked on the server on every call, and payment happens outside the chat on Stripe's page. Only the signed webhook changes the plan; the upgrade tool itself never does.
- **What was hard and how I got past it:** in ChatGPT a report for a year with no orders failed, yet its 12 report-months stayed counted. I added a refund to the Workflow, once per report, and wrote a test for it.
- **What I will learn next on my own:** Stripe's subscription events (renewal, a failed payment, cancellation) and the Customer Portal, so a client can change or cancel their own plan.
