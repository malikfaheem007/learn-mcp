# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live server:** https://learn-mcp-step-19.learn-mcp-3.workers.dev/mcp (production, version `ad60eada`)

## Setting up (prompt 1)

Copied from `step-18-deploy-and-test`: code and config only. These were left behind:

- the step README, notes and screenshots;
- the local secret files;
- step 18's release evidence: `plan.md`, `VERIFICATION.md`, `test-runs/`, `verification/browser/`, `verification/oracle-results.md`, `evals/manual-pass.md`, `evals/release-pass.json` and the staging oracle data.

`REVIEW.md` keeps its rules, and step 18's review of 1.0.0 stays in step 18. Every `step-18` name was changed to `step-19`: the Worker, the package (now 1.1.0), the server name, the queue and Workflow names and the test client names. Migrations were copied unchanged. The account stays the third one, `learn-mcp-3`.

**One deployed environment (approved on 2026-12-28).** Step 18 had staging and production. Step 19 deploys only production, `learn-mcp-step-19`, for two reasons:

- the third Cloudflare account has room for 2 more Hyperdrive configs per step (now 8 of 10, with step 20 still to come);
- Neon's `learn-mcp-2` has room for 1 more branch per step (now 8 of 10, plus a throwaway branch during each test run).

So:

- `environments.ts` lists only production, and the staging npm scripts are gone.
- `npm run dev` uses the step-19 Neon branches, through the connector strings in the git-ignored `.env.step-19`.
- The eval variables are now `MCP_URL` and `MCP_ACCESS_TOKEN`.
- `RELEASE.md` has a note on how its staging steps apply now.
- CI is the new `.github/workflows/step-19-ci.yml`: checks, plus the isolation suites on their own Neon branch. It has no deploy job, because I deploy from my machine.

**compatibilityDate is 2026-12-24, not 2026-12-28.** The Workers runtime pinned in the lockfile (workerd 1.20261210.1, used by the tests and `cf dev`) refuses any date after 2026-12-24. With 2026-12-28, every test failed to start. Upgrading cf, the Vite and Vitest plugins and workerd would change pinned versions in a copy step, so I kept them and used the newest date they run.

Step 19's own resources, none shared with an earlier step:

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-19` | made on the first deploy |
| D1 (sign-in data only) | `learn-mcp-step-19-auth` | made; sign-in migrations applied locally and at Cloudflare |
| KV (settings cache) | `learn-mcp-step-19-cache` | made |
| Queues | `learn-mcp-step-19-order-imports`, `-events`, `-audit`, each with a `-dlq` | made |
| Workflow | `learn-mcp-step-19-sales-report` | made on the first deploy |
| Neon, shared database | branch `step-19` of `learn-mcp-2`, from `step-18` | made by Claude through the Neon API; its owner string written straight into `.env.step-19`, never shown |
| Neon, retail company | branch `step-19` of `stockroom-tenant-retail-2`, from `step-18` | made by me in the Neon console; I pasted its owner string into `.env.step-19` myself |
| Connector passwords | `stockroom_connector` on both new branches | new passwords (`npm run db:connector` and `db:connector:retail`); each branch has its own copy of the role, so step 18's passwords didn't change |
| Hyperdrive | `learn-mcp-step-19` and `learn-mcp-step-19-retail`, caching off, as `stockroom_connector` | made by me, in my own terminal (`npm run hyperdrive -- create` and `-- create RETAIL`) |

- **Local secrets:** `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` are new random values in the git-ignored `.dev.vars`. Production gets its own at the first deploy.
- **Migrations:** both step-19 databases already had migrations 0001 to 0016 (`npm run db:migrate`: 0 applied on each).
- **Data:** the branches start with step 18's rows: company A's seed and test orders, and step 17's leftover test companies. All of it is fictional. New sign-ups get new companies, because the sign-in database is new.

**Checks after the copy:**

- `npm ci`, the typecheck and the architecture check ("6 rules") passed.
- The unit suite passed: 12 files, 163 tests. Step 18 had 164; the test that staging and production share nothing went with staging.
- `cf build --mode production` built.
- The cross-tenant and cross-user suites (`npx vitest run --maxWorkers=1 --testTimeout=120000 test/tenancy/`) passed: 2 files, 123 of 123 tests, in 21 minutes, on their own throwaway Neon branch, which they deleted (`learn-mcp-2` is back to 8 branches). Miniflare printed two "uncaught exception" lines from its local Workflow engine ("Engine was never started", "instance.not_found") at the end. They come from Workflow runs still settling when the suite closed, and no test failed.

## Designing the dashboard (prompt 2)

**The idea: approved parts.** The model never writes HTML or SQL. It picks from a fixed list of parts the server knows (book lesson 20.10), and the server fills each one with the caller's company data. So every widget shows only that company's data, payloads stay small, and the same answer works in Claude and in ChatGPT.

**What step 18 already gave me:** 24 tools, four with widgets (`list_orders` → orders table, `get_sales_summary` → sales chart, `open_order_form` → order form, `generate_sales_report` → task status), ten ready questions in `answer_business_question`, and the `monthly-sales-review`, `company-playbook` and `stockroom-events` skills. **What was missing:** a KPI card, a dashboard that shows several parts together, a forecast, and widgets for `view_draft` and `get_import_status`.

**1. A small widget library (prompt 3)** in `widgets/shared/`, every part with the same kind of props (`title`, `subtitle`, `currency`, ...) and the host's theme:

| Part | Used for |
|---|---|
| `KpiCard` | one number, its change from the previous period, progress to a target |
| `DataTable` | rows of orders, customers or products, with a next page |
| `BarChart` / `TrendChart` | a monthly trend or a top N; a forecast is drawn dotted and labelled as an estimate |
| `FormPanel` | the order form |
| `ReportView` / `StatusBadge` | the state of a report, an import or a task |

The four widgets I have are rebuilt on these parts. Their tools and `ui://` URIs stay the same, so the old tests and evals keep working.

**2. One new tool, `show_dashboard` (prompt 4).** Read-only, with a new `ui://stockroom/dashboard.html` widget. Its input is a title, a period (`from` and `to` as YYYY-MM) and 1 to 6 panels. Each panel is a `kind` (kpi, chart or table) and a `metric` from a fixed list:

- KPI: `revenue`, `orders`, `units`, `avg_order_value`, `target_progress` (the target comes from the company playbook)
- Chart: `sales_by_month`, `top_products`, `top_customers`, `revenue_by_city`, `revenue_by_category`, `forecast`
- Table: `largest_orders`, `slow_products`, `lapsed_customers`, `price_changes`, `recent_orders`

The server fills the panels with the functions it already has (`salesSummary`, `runQuestion`, `readPlaybook`, `readSettings`) in one tenant transaction. No company or user ID in the input, no free SQL, at most 10 rows a table. The **forecast** is a straight trend line (least squares) over the last 6 months, projected 1 to 3 months ahead, labelled "estimate" with its method; with fewer than 3 months of data it says it can't forecast yet. Every panel also comes back as one line of text, so a client that shows no widget still gets the answer.

**3. Widgets for two existing tools (prompt 4):** `view_draft` gets a draft card (the draft from the `UserState` Durable Object, as a table with a total), and `get_import_status` gets a status badge.

**Ten intents mapped to tools, skills and widgets:**

| # | The user asks | Tools | Skill | Widgets |
|---|---|---|---|---|
| 1 | "How did we do last quarter?" | `show_dashboard` (revenue and orders against the quarter before, `sales_by_month`, `top_products`) | none | 2 KPI cards, trend chart, table |
| 2 | "Show me last quarter's sales forecast" | `show_dashboard` (`forecast`, `sales_by_month`) | none | trend chart with a dotted estimate, KPI card |
| 3 | "Are we on track for this month's target?" | `show_dashboard` (`target_progress`, `revenue`) | `company-playbook` | KPI card with a progress bar |
| 4 | "Prepare the November sales review" | `get_company_settings`, `show_dashboard`, `list_orders` | `monthly-sales-review` (with `company-playbook`) | dashboard, orders table and a written review |
| 5 | "Who are our biggest customers, and who stopped buying?" | `show_dashboard` (`top_customers`, `lapsed_customers`) | none | bar chart, table |
| 6 | "Which products are slow and which are growing?" | `show_dashboard` (`top_products`, `slow_products`, `price_changes`) | none | bar chart, 2 tables |
| 7 | "Show customer X's orders in October" | `list_orders` (customer, from, to) | none | orders table |
| 8 | "Sales by city and by category" | `show_dashboard` (`revenue_by_city`, `revenue_by_category`) | none | 2 bar charts |
| 9 | "I want to enter an order" / "show my draft" | `open_order_form`, `view_draft`, `find_products` | none | order form, draft card |
| 10 | "Build the board report" / "how far is my import?" | `generate_sales_report` (a Task) or `start_sales_report` with `get_report_status`; `get_import_status` | none | report view, status badge |

**How the model chooses:** the tool descriptions say that one question goes to `get_sales_summary` or `answer_business_question`, an overview, "how did we do", a dashboard or a forecast goes to `show_dashboard`, and a list of orders goes to `list_orders`. The `monthly-sales-review` skill is changed to use `show_dashboard` first.

**Governance and tenant isolation:**

- The company comes only from the token (step 7's tenant module), and every panel is filled inside a row-level-security transaction.
- A drill-down inside a widget calls only read tools, with the user's own token (lesson 20.4).
- Text from the data (customer and product names) is escaped by React, never inserted as HTML (lesson 20.7).
- Payload limits: 6 panels, 10 rows each.
- The `ARCHITECTURE.md` rules don't change: the new tool doesn't import the database driver and goes through the tenant helper. `show_dashboard` joins the cross-tenant suite.

## The widget library (prompt 3)

The four screens were each drawing their own tables, totals and bars, with their own CSS. Now they are put together from one small library in `widgets/shared/ui/`:

| Part | File | What it shows |
|---|---|---|
| KPI card (`KpiCard`, `KpiRow`) | `KpiCard.tsx` | one headline number, its change from a previous period (arrow and colour, so it doesn't rest on colour alone) and its progress towards a target |
| Table (`DataTable`) | `DataTable.tsx` | rows of records, sticky header, numbers right-aligned, a footer for Load more |
| Bar chart (`BarChart`) | `BarChart.tsx` | a trend (`layout="columns"`) or a ranking (`layout="rows"`); a point marked `estimate` is hatched and labelled, ready for the forecast; a hidden table for screen readers |
| Form (`FormPanel`, `Field`, `FieldRow`) | `FormPanel.tsx` | a form the user sends themselves; everything is disabled while it sends, so an order can't go twice |
| Report view (`ReportView`, `StatusBadge`) | `ReportView.tsx` | a badge, a progress bar that moves with the work's steps, the steps, then the result |

- **Same props everywhere:** every part takes `title`, `subtitle` and, for money, `currency` (`PartProps` in `parts.ts`), and formats numbers with one function, `formatValue` (money, count or percent).
- **Same theme everywhere:** the parts' CSS (`parts.css`) uses only the `--sr-*` tokens from `theme.css`, which take the host's own variables first, so the parts match each other in Claude and ChatGPT, light and dark.
- **Frames:** `WidgetShell` (heading, then connecting, waiting or the tool's error) and `PartFrame` (a part's own title and subtitle).
- **The screens now:** orders table = a table; sales chart = KPI cards and a bar chart; order form = a form panel; task status = a report view with KPI cards and two ranking charts. Their tools and `ui://` URIs didn't change.
- **Descriptions for the model:** `PARTS` in `src/widgets.ts` says what each part shows, when it is right and when it is wrong. Each screen's resource description now says what it shows, which parts it is made of, and when another screen is better ("Pick it to see or look up orders themselves; for totals or a trend the sales chart is better"). The tool descriptions are unchanged; prompt 4 changes them with the new tools.
- **Checks:**
  - typecheck and architecture check ("6 rules") passed.
  - Unit suite: 13 files, 190 tests passed. It includes the new `test/unit/widget-parts.test.ts` (19 tests: number formats, change and target maths, the chart axis, and that every screen is built only from library parts, uses every part, and says when to pick it). The escaping test now checks the 8 library files too.
  - The widget tests over MCP (`widgets`, `widget-*`): 7 files, 75 tests passed on a throwaway Neon branch, which they deleted.
  - Widget sizes stayed about the same (457 to 466 KB each).

## Tools, skill and screens for the ten intents (prompt 4)

**New tool: `show_dashboard`** (`src/dashboard.ts`, `src/dashboard-tools.ts`, screen `widgets/dashboard/`). Read-only, `stockroom:read`. The model gives a title, a period of months (YYYY-MM, at most 24) and 1 to 6 panels, each one metric from a fixed list of 16:

- KPI cards: `revenue`, `orders`, `units`, `avg_order_value` (each against the same number of months just before), `target_progress` (revenue against the playbook's monthly target times the months; "no target" when there is none).
- Charts: `sales_by_month`, `top_products`, `top_customers`, `revenue_by_city`, `revenue_by_category`, `forecast`.
- Tables: `largest_orders`, `slow_products`, `lapsed_customers`, `price_changes`, `recent_orders`.

Every panel is filled in one `forTenant` transaction with the SQL the other sales tools already run (`salesSummary`, `runQuestion`, `listOrders`, `readPlaybook`, `readSettings`), so the dashboard and those tools always give the same figures. Rankings and tables show at most 10 rows. Each panel also comes back as one line of text, so ChatGPT or any client without the screen still gets the answer.

**The forecast:** a straight trend line (least squares) through the recorded months up to the period's end (at most 6, starting at the first month with sales; a month with no sales counts as 0), carried 3 months forward, never below 0. It is hatched on the chart and called an estimate in the panel, the note and the text, with its method. With fewer than 3 months of sales it says so and estimates nothing.

**Two changes from the design (prompt 2):**

- A panel is only `{ metric }`, not `{ kind, metric }`: each metric has exactly one kind of panel, so the model can't ask for a shape that makes no sense (a forecast as a KPI card).
- The dashboard screen calls no tools: everything it shows is in its own result. The one screen that calls back is the import status screen (Check again calls `get_import_status`, a read tool, with the user's own token through the host).

**Screens for existing tools:** `view_draft` shows a draft card (KPI cards for customer, date and estimated total, a table of lines, what must be fixed); it changes nothing, and submitting stays with `submit_draft` and the user's confirmation. `get_import_status` shows a status screen (badge, progress, saved, failed and remaining counts, why rows failed, Check again while it runs). The library gained a `text` format, so a KPI card can show a name or a date.

**Descriptions:** `get_sales_summary` is now for one breakdown and sends "several figures together" to `show_dashboard`; `answer_business_question` and `list_orders` name `show_dashboard` too. The words the screen tests pin ("Shows ...", "bar chart", "list_orders (a table)", "shows no screen") are kept.

**Skill:** `monthly-sales-review` now starts with `show_dashboard` for the review month (revenue, orders, average order value, target progress, top products, top customers), then `list_orders`; `get_sales_summary` for the two months side by side and `answer_business_question` only when the review needs them.

**The ten intents, as built:**

| # | The user asks | Tool calls | Skill | Screens |
|---|---|---|---|---|
| 1 | "How did we do last quarter?" | `show_dashboard` (revenue, orders, sales_by_month, top_products) | none | KPI cards against the quarter before, chart, ranking |
| 2 | "Show me last quarter's sales forecast" | `show_dashboard` (forecast, revenue) | none | chart with 3 hatched estimates, KPI card |
| 3 | "Are we on track for this month's target?" | `show_dashboard` (target_progress, revenue) | `company-playbook` (optional) | KPI card with progress bar |
| 4 | "Prepare the November sales review" | `get_company_settings`, `show_dashboard`, `list_orders` | `monthly-sales-review` | dashboard, orders table, written review |
| 5 | "Biggest customers, and who stopped buying?" | `show_dashboard` (top_customers, lapsed_customers) | none | ranking, table |
| 6 | "Which products are slow and which are growing?" | `show_dashboard` (top_products, slow_products, price_changes) | none | ranking, 2 tables |
| 7 | "Quetta Grocers' orders in October" | `list_orders` (customer_id, from, to) | none | orders table |
| 8 | "Sales by city and by category" | `show_dashboard` (revenue_by_city, revenue_by_category) | none | 2 rankings |
| 9 | "Enter an order" / "show my draft" | `open_order_form`, or `add_to_draft` then `view_draft` | none | order form, draft card |
| 10 | "Build the board report" / "how far is my import?" | `generate_sales_report` (a task), `get_import_status` | none | progress screen, import status screen |

**Evals left as they are:** the tool-choice cases that ask for one breakdown or one question (tc-01 to tc-03, tc-06 to tc-08, tc-10) still expect `get_sales_summary` or `answer_business_question`, not `show_dashboard`. The new descriptions say one breakdown stays on the chart or as text, so a model that opens a dashboard for these would be a regression the eval should catch. Prompt 5 adds the dashboard prompts.

- **Checks:**
  - `npm run build:widgets` built 7 screens (dashboard 463 KB, draft card 458 KB, import status 460 KB, the others 457 to 466 KB). typecheck and the architecture check ("6 rules") passed.
  - Unit suite: 14 files, 217 tests passed, with the new `test/unit/dashboard.test.ts` (schema limits, months and periods, the forecast maths, the text summary, the screens' readers).
  - Full suite on a throwaway Neon branch: 64 files, 1,213 of 1,218 tests passed in 81 minutes. The 5 failures were network drops ("Connection terminated unexpectedly", "proxy request failed") in 4 older files (alarm, data-matrix, report-tools, search). Run again on their own, those 4 files passed: 148 of 148. Both runs deleted their test branch; only the step branches are left in learn-mcp-2.
  - The new `test/dashboard.test.ts` checks the KPI cards against `get_sales_summary`'s totals, the target, the forecast months and estimates, the 10-row tables and the refusals; the cross-tenant suite and the data matrix now call `show_dashboard` as both companies, and company B saw none of company A's figures.

## The dashboard eval (prompt 5)

**What it measures:** for 20 realistic requests, does the model choose the right screen, and for a dashboard the right panels? Twelve requests need a dashboard and eight need a simpler screen (the sales chart, the orders table, the order form, the draft card, the import status, the report task). Generative UI should also know when NOT to build a dashboard. Every one of the ten intents (prompt 2) has at least one request.

**The files:**

- `evals/dashboard-intents.json`: the 20 requests. Each has the first tool expected (and any "or" tools, with the reason), the screen, the panels the dashboard must have, panels it must not have (a forecast nobody asked for), and the number of months where the request names them.
- `evals/dashboard-intents.ts`: the schema and the scoring. The first call decides the tool; the panels are checked on the first `show_dashboard` call, so for the monthly review they are checked after `get_company_settings`. Extra fitting panels are allowed.
- `npm run eval:dashboard` (`scripts/eval-dashboard.ts`): part 1 sends each request to the Claude API with the deployed server's tools and scores the first call; part 2 runs the 19 read-only requests through the MCP connector with only read-only tools switched on. It writes a table to `evals/results/`. With `-- --check` it checks the case file only, at no cost.
- `test/unit/dashboard-intents.test.ts`: on every push, checks every tool, screen and metric still exists, that the connector run is read-only, and the scoring.
- `evals/dashboard-manual-pass.md`: the same 20 requests, typed by hand into claude.ai and ChatGPT, with a results table.

**No API credits,** so the script's two parts don't run (as in steps 17 and 18). The manual pass replaces them.

**Scored from the server, not screenshots:** `show_dashboard` now writes one `dashboard.shown` log line with the panel names and the number of months. These are names from the server's fixed list, like a tool name: never the title, the dates or a figure. A unit test checks this. With the `audit_log` (first tool, client, time), that is enough to score each request.

**One old case changed:** tool-choice tc-22 ("Have we reached this month's sales target yet?") also accepts `show_dashboard` now, because its target card answers exactly that.

- **Checks:**
  - `npm run eval:dashboard -- --check`: 20 cases (12 want a dashboard), 19 in the connector run. OK.
  - typecheck and the architecture check ("6 rules") passed. Unit suite: 15 files, 229 tests passed.
  - `test/dashboard.test.ts` over MCP: 11 of 11 passed, with the log line in place.

**The first step-19 deploy (28 December 2026):** `npm run deploy:production` uploaded version `ad60eada` to https://learn-mcp-step-19.learn-mcp-3.workers.dev/mcp. Production got its own new `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY`. Node made them at random into a `--secrets-file`, which was deleted straight after, so no value is in the repo or the chat. A minute after the deploy, `npm run smoke:production` passed: "production answers as itself". (Straight after the deploy it answered 404 while the new workers.dev address came up.)

**The manual pass (28 December 2026, version `ad60eada`).** First I set up the test company: I signed up on production as its admin, and Claude copied in the demo sales (`npm run db:seed:production`). Then, from claude.ai, I set the company settings and a monthly target of 100,000, added a one-line draft and imported 3 past orders. Then I typed the 20 requests into claude.ai (incognito, only this connector) and ChatGPT (the app attached with "@"), each in a new chat. Claude scored every one from the `audit_log` and the `dashboard.shown` lines, not from screenshots. The full table is in `evals/dashboard-manual-pass.md`.

| | First try | Final | Dashboard requests (first try) | Other screens (first try) |
|---|---|---|---|---|
| claude.ai | 14 of 20 | 15 of 20 | 6 of 12 | 8 of 8 |
| ChatGPT | 18 of 20 | 19 of 20 | 10 of 12 | 8 of 8 |

**What the run showed:**

- **Both clients never built a dashboard when a simpler screen was right.** The chart, orders table, order form, draft card, import status and report requests all got their own screen in both clients, 16 of 16.
- **When a dashboard was right, claude.ai often answered with text instead.** For "X and Y" questions that `answer_business_question` already has presets for, Claude called those presets and wrote the answer, even on the retry. These were biggest and lapsed customers, products selling and gone quiet, city and category, the next three months, and one quarter against the one before (di-04, di-06, di-07, di-08, di-11). It built a dashboard when the request said "dashboard" or "overview", or needed something only the dashboard has (the target card, the review's six panels). ChatGPT built a dashboard for all of these but di-07.
- **When the dashboard was chosen, the panels were right every time.** All 20 dashboards the two clients built (9 in claude.ai, 11 in ChatGPT) had every needed panel and the right months, apart from claude.ai's first di-03 (a quarter instead of this month's target). Extra panels were sensible ones, such as target progress on a month's headline numbers.
- **Skills made the difference for the monthly review.** claude.ai followed `monthly-sales-review`: settings, then the dashboard with its six panels, then the orders. ChatGPT gets no skills over MCP. Its first try started a long report task instead, and only its retry opened the dashboard.
- **Calls come in steps.** Both clients often call two or three tools at once, so the scoring reads the model's first step (the calls started together) rather than a single first call. `evals/dashboard-intents.ts` and its test were changed to this rule after the first batch. This changed none of the earlier results.

**Not changed yet:** the descriptions of `answer_business_question` and `show_dashboard`. Changing them now would make the two clients' runs incomparable. Prompt 6 decides whether they should change.

**Test data left in production:** the run started 5 sales reports in the test company (di-10 and di-20 in both clients), all fictional and waiting for approval, and one draft.

## Generative UI or a fixed UI? (prompt 6)

**In short:** generative UI was the right choice for open questions about the numbers, where each manager wants a different mix of figures. A fixed UI is better for jobs done the same way every time: entering an order, a draft, an import, a report for the board, and the monthly review. The approach that worked here is a mix. The model chooses among fixed, tested screens and approved parts, but never draws the screen itself.

### Where generative UI worked well

- **Open questions got a screen that fits them.** The model picked the panels from a list of 16 for 20 different dashboards, and every one had the panels the question needed and the right months, apart from claude.ai's first di-03. "Just the headline numbers" got KPI cards only; "revenue, orders and our best-selling products" got exactly those; "the monthly trend" added the chart. With a fixed screen, the user would have had to find the right page and filters themselves, or a developer would have had to build a page for each mix.
- **One call instead of many.** Where claude.ai did not use the dashboard, it answered the same question with 3 to 8 calls to `answer_business_question` and `get_sales_summary` (di-07 took 8). In the whole run, `answer_business_question` was called 76 times and `show_dashboard` 20 times. A dashboard answers a two-part question in one call of about 2 seconds (median 1.9 s, at most 3.2 s, from the audit log), and the user sees the figures instead of reading them.
- **Figures only the dashboard has.** Target progress (di-03) and the forecast (di-05, and ChatGPT's di-04) are only in the dashboard. Without it the model would compute them in the chat, and nothing would check its arithmetic.
- **It knew when NOT to build a dashboard.** Both clients chose the simple screen in all 16 of the requests that needed one (a chart, the orders table, the form, the draft card, the import status, the report). So the tool descriptions' "for one breakdown, get_sales_summary is enough" worked.
- **Approved parts kept it safe.** The model chose names from a list; the server filled them inside the company's own transaction, with at most 6 panels and 10 rows each. So a generated screen could not show another company's data, run its own SQL or grow without limit, and the cross-tenant suite tests this. Every dashboard also came with a short text summary for clients that show no widget.
- **The same screens in both clients.** The widgets use only the standard MCP Apps API, so claude.ai and ChatGPT showed the same dashboard, chart and cards.

### Where a fixed UI would have been better

- **A job done the same way every month: the monthly review.** claude.ai got it right only because the `monthly-sales-review` skill told it which six panels to show. ChatGPT gets no skills over MCP, and its first try started a long report task instead (di-10); only its retry opened the dashboard. A review that changes shape from month to month, or from client to client, can't be compared with last month's. Here a fixed review screen is better: the same panels every time, chosen by the client, not by the model.
- **The same question, a different screen.** For "who are our biggest customers, and who stopped buying?", ChatGPT showed a dashboard but claude.ai answered in text, both times (di-06). The same happened for products, cities and categories, the forecast and the quarter comparison (di-04, di-07, di-08, di-11). claude.ai built a dashboard for only 6 of the 12 dashboard requests on the first try, and 7 of 12 in the end. A manager who saw a customers screen yesterday expects it again today. Where people need the same view every time, a fixed screen is more predictable than one the model picks.
- **Entering and changing data.** The order form, the draft card and the confirmations are fixed on purpose. Their fields are checked by the server, and the user knows where everything is. A form generated on each request would be harder to trust and to test.
- **Progress and reports to share.** The import status and the report's progress screen show the state of a job, which must look the same each time. The board report is shared and compared quarter to quarter, so its fixed layout from `generate_sales_report` is right. A generated layout would change between quarters.
- **Long lists.** Paging through orders is a table's job; `list_orders` was chosen every time it was needed.
- **Speed for one figure.** A dashboard takes about 1.9 s against about 1.1 s for one preset question. For a single number in a sentence, text is faster and enough.

### Rule of thumb for Stockroom

| The request | Best screen |
|---|---|
| An open question mixing several figures, a target or a forecast | Generative: `show_dashboard` with the panels the question needs |
| One breakdown (a trend, a ranking) | A fixed screen: the sales chart |
| A recurring review or a report people compare | A fixed layout: the review's six panels, the report |
| Entering an order, the draft, an import, a long job | A fixed form or status screen |
| One number in a sentence | Text |

### What I would change next (not done in this step)

Each of these changes a tool description or a screen, so all 30 tool-choice requests and these 20 would have to be run again in both clients afterwards, in a commit of its own:

1. **Send two-part questions to the dashboard.** `answer_business_question` would say: "for two or more of these questions at once, use `show_dashboard`, which shows them together". This targets claude.ai's five final fails.
2. **A fixed monthly review.** Add a `monthly_review` preset to `show_dashboard` that always shows the same six panels. Then ChatGPT, which gets no skills, shows the same review as claude.ai, and the skill only explains it.
3. **Keep the model's choice for open questions.** Nothing else should become fixed. The run showed the chosen panels were right whenever a dashboard was built.

## Screenshots

- **`claude.png`** (28 December 2026, production `ad60eada`): one claude.ai chat, two intents, two screens. "A dashboard for July to September 2026: revenue, orders and our best-selling products" got the **sales dashboard**: KPI cards against April to June, the monthly chart and the top products. "Now show me a chart of our sales by month for 2026" got the **sales chart**. Claude took it in my Chrome with Claude in Chrome and joined the two parts, cropped to the chat, with no sidebar or email.
- **`chatgpt.png`** (same day and version): one ChatGPT chat, two intents, two dashboards with different panels. The July to September request got KPI cards, the monthly chart and the top products. "Show me a chart of our sales by month for 2026" got a 12-month dashboard with revenue and the monthly chart (`dashboard.shown`: `sales_by_month`, `revenue`), not the sales chart claude.ai chose. I took it in two parts, and Claude joined them. **Worth knowing:** under our dashboard widget, ChatGPT also drew its own version of the same figures ("Sales Dashboard - Q3 2026", in green), so the user saw the quarter twice. A host can add its own UI on top of a widget; the text summary it drew from is ours, so the figures matched.

## Reflection

- **What I learned:** I learned to give the model approved parts to choose from, not a whole screen to draw. Every time it built a dashboard, it picked the right panels, while the server kept control of the data, the limits and which company's rows it could see.
- **What was hard and how I got past it:** The hard part was claude.ai answering with text tools instead of the dashboard, even on the retry. I got past it by reading the audit log and the `dashboard.shown` lines to see exactly which tools it chose. I scored by the model's first step and wrote down the pattern (two-part questions that `answer_business_question` already has presets for) instead of guessing.
- **What I will learn next on my own:** Next I will learn to improve tool descriptions with the eval. I will change `answer_business_question` so it sends two-part questions to `show_dashboard`, then run both evals again in both clients and compare the results.
