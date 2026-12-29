# Changelog: Stockroom sales assistant (learn-mcp-step-20)

Newest release first. How entries are written: `RELEASE.md`, section 2.

## Unreleased: 1.2.0 (step 20)

Commit and Worker version: filled in when released.

**Added**
- Plans (Free, Pro $29, Team $99) with monthly limits, in `src/plans.ts`, and a public `/plans` page.
- `upgrade_plan` (owners and admins): a link to Stripe Checkout (test mode), made on the server and recorded against the company. The plan changes only through the webhook.
- `POST /stripe/webhook`: checks Stripe's signature, finds the company only from the recorded Checkout session, applies each event once and never an older one over a newer one.
- Migration `0017_billing.sql` (`billing_accounts`, `billing_checkout_sessions`, `billing_events`) and `npm run stripe:setup`.
- Monthly usage per company in a `CompanyUsage` Durable Object (`org:<orgId>`), checked on every tool call: at the limit a call is refused with `Plan limit reached (402)` and the `/plans` link, and the audit log says `plan_limit` (migration `0018_audit_plan_limit.sql`).
- `get_my_plan` and its plan-card screen: the plan, this month's usage and when it starts again. No checkout in it.
- `BILLING_LINKS` (on/off): off keeps the limits but drops upgrade links, prices and `upgrade_plan`, for a ChatGPT listing.
- `DISTRIBUTION.md`: directory checklists, privacy policy and terms drafts, reviewer test plan.
- Reports and imports count their size (report-months, imported rows), and one that uses 25% or more of the monthly limit asks the user first.

**Changed**
- `upgrade_plan` opens Stripe Checkout with a URL-mode elicitation where the client supports it, and gives the plain link otherwise.
- The server is `learn-mcp-step-20`, with its own D1, KV, queues, Workflow, Hyperdrive configs and Neon branches; nothing is shared with step 19.

## 1.1.0, 28 December 2026 (step 19)

Released as `learn-mcp-step-19`, Worker version `ad60eada`, deployed in full from my machine (step 19's NOTES.md).

**Added**
- `show_dashboard`: an intent-driven sales dashboard of up to six panels (KPI cards, charts, tables) chosen by the model from a fixed list of 16 metrics, including progress to the playbook's monthly target and a three-month revenue forecast from a straight trend line, labelled as an estimate (`src/dashboard.ts`, `src/dashboard-tools.ts`, `widgets/dashboard/`).
- Screens for `view_draft` (a draft card) and `get_import_status` (a status screen with Check again).
- A dashboard eval: 20 requests with the expected tool, screen and panels (`evals/dashboard-intents.json`), `npm run eval:dashboard` and a manual pass for claude.ai and ChatGPT (`evals/dashboard-manual-pass.md`).
- A `dashboard.shown` log line with the metric names and month count of each dashboard, so the eval is scored from Workers Logs.

**Changed**
- The server is `learn-mcp-step-19`, with its own D1, KV, queues, Workflow, Hyperdrive configs and Neon branches; nothing is shared with step 18.
- One deployed environment, production. Step 18's staging environment and its scripts are gone (`environments.ts`), and `npm run dev` uses the step-19 Neon branches.
- The eval variables are `MCP_URL` and `MCP_ACCESS_TOKEN` (they were `STAGING_MCP_URL` and `STAGING_ACCESS_TOKEN`).
- tool-choice case tc-22 ("have we reached this month's target?") also accepts `show_dashboard`.
- `get_sales_summary`, `answer_business_question` and `list_orders` say when `show_dashboard` is the better screen. The `monthly-sales-review` skill starts with a dashboard of the month.
- The four screens are built from one widget library (`widgets/shared/ui/`: KPI card, table, bar chart, form, report view) with the same props and the host's theme. They look and behave as before; the sales chart's totals are now KPI cards. Each screen's resource description says which parts it is made of and when to pick it (`PARTS` and `WIDGETS` in `src/widgets.ts`).

**Fixed**
- `scripts/rollout.ts` runs cf straight through node, so a rollback works on Windows. Found by the practice rollback on staging. Release tooling only; the server is unchanged. REVIEW.md, finding 9.

## 1.0.0, 27 December 2026: the first production release

Commit `4b4399f` (the same source as `b800cd7`), Worker version `65a2be56`, deployed in full from my machine (RELEASE.md, section 5).

**Added**
- Three environments, dev, staging and production, each with its own D1, Neon databases, Hyperdrive, KV, queues, Workflow and secrets; nothing shared (`plan.md`, `environments.ts`).
- One `cloudflare.config.ts` that returns a complete config per mode and stops on an unknown mode.
- CI (`.github/workflows/step-18-ci.yml`): checks and the isolation suites on every push; on `main`, one build deployed to staging, a smoke check, the release gate, then production after my approval.
- The release gate (`scripts/release-gate.ts`) and the manual tool-choice pass (`evals/manual-pass.md`, `evals/release-pass.json`).
- The smoke check (`scripts/smoke-check.ts`) and the cross-client test plan (`TEST-PLAN.md`).

**Changed**
- Queue consumers pick their work by the queue name's ending (`src/queues.ts`), so the same code serves staging's and production's queues.
- The server and Worker are named `learn-mcp-step-18`.

**Fixed**
- `compare_designs` no longer says the total is the same in both designs. The flat sheet is a frozen copy, so orders added after it make the totals differ; the explanation now says where a difference comes from (`src/compare-designs.ts`, with a unit test). REVIEW.md, finding 1.

**Data and migrations**
- No new migration. Production gets the existing D1 and Neon migrations, run from my machine before approval, plus test users A and B and company A's seed data.
