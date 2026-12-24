# Step 17 notes: Testing and observability

**Live server:** https://learn-mcp-step-17.learn-mcp-3.workers.dev/mcp (version `3e295e9b`, on the third Cloudflare account)

**Project defence:** not needed for this step (the next milestone is step 18).

From this step on, the server runs in a **third Cloudflare account**
(`learn-mcp-3`). The second account, which holds steps 12 to 16, is at the
Workers Free limit of 10 Hyperdrive configs (two for each step), and those
steps stay live until they are graded. The retail company also has a **new
Neon project**, `stockroom-tenant-retail-2`: the first one reached Neon's free
limit of 10 branches at step 16, and its branches form a chain (each step's
branch is the parent of the next), so none can be deleted while the later
ones need it.

## Setting up (prompt 1)

Copied from `step-16-security-hardening` (code and config only, not its
README, notes, screenshots or local secret files), with every `step-16` name
changed to `step-17`, the account set to `learn-mcp-3`, and
`compatibilityDate` set to 2026-12-22. Migrations were copied unchanged.

Step 17's own resources, none shared with an earlier step:

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-17` |
| D1 (sign-in data only) | `learn-mcp-step-17-auth`, sign-in migrations applied |
| KV (settings cache) | `learn-mcp-step-17-cache` |
| Queues | `learn-mcp-step-17-order-imports`, `-events`, `-audit`, each with a `-dlq` |
| Workflow | `learn-mcp-step-17-sales-report` (made on the first deploy) |
| Neon, shared database | branch `step-17` of `learn-mcp-2`, from `step-16` (migrations 0001 to 0016 already there) |
| Neon, retail company | branch `step-17` of the new project `stockroom-tenant-retail-2`, from its empty `production`; migrations 0001 to 0016 applied |
| Hyperdrive | `learn-mcp-step-17` and `learn-mcp-step-17-retail`, caching off, as `stockroom_connector` with a new password on each database |

The owner and connector connection strings are in the git-ignored
`.env.step-17`, and the local secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_HMAC_KEY`, both newly generated) in the git-ignored `.dev.vars`.

Checks after the copy: `npm ci` and the typecheck passed. The full suite (50 files, 998 tests, about 88 minutes) had 6 failures on the first run. Five were network errors reaching Neon ("temporarily_unavailable", "proxy request failed", "Connection terminated unexpectedly"). The sixth, in `test/audit.test.ts`, is a flaky test: two audit lines made in the same millisecond, read back with `ORDER BY at`, can come back in either order. A rerun of the five files failed 6 different tests, all on network errors, and a third run of the two files still failing passed (143 of 143). So every test has passed at least once against the step 17 resources.

To fix in prompt 3: make the audit test independent of the order of lines with the same time.

## Test plan (prompt 2)

What the server has to test: 24 tools, 4 widgets (`ui://`), the skills (`skill://`), no prompts (`prompts/list` must stay empty), two Durable Objects (`UserState`, `CompanyEvents`), three queue consumers with their dead-letter queues (order imports, events, audit), one Workflow (`SalesReportWorkflow`) behind the report Task, events (poll, subscribe, webhooks, outbox), and auth (OAuth, scopes, sign-in pages). Before this step, 48 of the 50 test files needed a Neon branch, so there was no fast suite.

| Kind | Where it runs | What it catches that the others don't |
|---|---|---|
| Unit (`test/unit/`, new) | Workers runtime, no Neon or network, seconds; in CI on every push | A wrong rule or sum, pointed to the exact function: the webhook SSRF guard, signatures, CSV parsing, sealed confirmations, report totals, schema limits. Never fails on the network |
| Integration over MCP | Workers runtime with this run's Neon branch, real tokens on `/mcp`; on my machine before each deploy | The pieces together: OAuth, scopes, row-level security, the tenant router, the real queue, Workflow and Durable Object paths, and that no company or user sees another's data |
| Evals (prompt 4) | The Claude API with my staging server | Whether the model picks the right tool and arguments. Tests name the tool themselves, so they can't catch overlapping tools or weak descriptions |
| Manual pass (prompt 4) | claude.ai, Claude Desktop, ChatGPT | Whether widgets and confirmations really show in each client |

Gaps found, to fill in prompt 3: a unit suite (`npm run test:unit`) with no Neon; a cross-user suite (two users in one company: drafts, rate limits, unpublished reports, confirmation tokens); the flaky audit test; one retry for Neon network errors in the integration run.

My decision: CI runs only the unit suite (and later the architecture check), so GitHub holds no secrets. The full suite runs on my machine before deploying.

## Unit and integration tests (prompt 3)

Vitest already ran in the Workers runtime with Cloudflare's Vitest plugin (`vitest.config.ts`, reading `cloudflare.config.ts`), and every integration test already called the server over MCP. This prompt added what the test plan found missing.

**A fast unit suite.** `npm run test:unit` (`vitest.unit.config.ts`) uses the same runtime and bindings but no Neon branch: Hyperdrive points at an address where nothing listens, so a test that tried to use the database would fail at once. 8 files, 142 tests, under a minute, and it is what CI will run on every push. New files in `test/unit/`:

| File | What it checks |
|---|---|
| `webhooks.test.ts` | The SSRF guard: https only, no IP literals or local names, every private, loopback, link-local (cloud metadata), carrier NAT and documentation range refused in IPv4 and IPv6, a name with any private address refused; `whsec_` secrets and the HMAC signature a receiver can verify |
| `csv.test.ts` | Quoted cells with commas, line breaks and doubled quotes, Windows line endings, blank rows still counted, the byte order mark, an unclosed quote named by row |
| `confirm.test.ts` | A sealed confirmation is accepted only for the same company, user, tool and arguments; refused for a colleague, another company, another tool, changed arguments, after expiry, or with one character changed |
| `scopes.test.ts` | Admin tools behind `stockroom:admin`, first connection without admin, 403 `insufficient_scope` naming the missing scope, a batch can't hide a method |
| `sales-report.test.ts` | Report periods (1 to 24 months, leap years), adding pages in whole cents, top 10 with ties by ID, the same pages giving the same report in any order |
| `tool-result.test.ts` | Logs keep the SQLSTATE and schema names but never the data; stored text stays on one line, without backticks or control characters |

**Proof the unit suite catches a bug:** I removed the `169.254` (link-local) line from `isPublicIPv4` in `src/webhooks.ts` and ran the webhook tests: `× refuses 169.254.169.254 (link-local: cloud metadata)`, 1 failed, 60 passed. Then I put the line back (`git diff` empty).

**Two users in one company.** `test/tenancy/cross-user.test.ts`: Alice and Bob, both members of the same company, signed up in the sign-in database, calling `/mcp` with real access tokens. Bob sees an empty draft while Alice has one, can't clear or submit hers, can't use her confirmation token (while Alice can), is still served when Alice has used up her reads, and gets the same answer about Alice's unpublished report as about an ID nobody has. Each check has a positive control. 5 of 5 passed.

The first version of the token test failed: Bob's replay of Alice's token came back `cleared: true`. That was not a leak. Bob's own draft was empty, and clearing an empty draft asks for no confirmation, so the token was never checked. Bob now has a draft of his own first, and the test proves the token is refused for him. The tests with many calls also needed 2 minutes instead of 30 seconds.

**The flaky audit test** (`test/audit.test.ts`) now compares the two actions sorted, because both lines can carry the same millisecond.

**One retry for network errors.** `vitest.config.ts` now has `retry: 1`: a run of about 90 minutes against Neon in Singapore sees a dropped connection now and then. Vitest marks a test that passed only on the retry (`retry x1`), so a flaky test is still visible; the unit suite has no retry.

Checks: `npm run typecheck` passed, `npm run test:unit` 142 of 142, and `test/tenancy/cross-user.test.ts` with `test/audit.test.ts` against a Neon test branch passed. The full suite runs again before the deploy in prompt 7.

## Eval set (prompt 4)

**Why there is no automated run.** I have no Claude API credits, so `npm run evals` never ran. As the submission checklist allows ([The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)), the script is still written, and the same 30 requests are typed by hand into claude.ai and ChatGPT, with first-try and final results in `evals/manual-pass.md`.

What is in `evals/`:

- `tool-choice.json`: 30 realistic requests, 16 from a sales manager and 14 from staff, each with the tool that should be called first, the arguments that matter, and the screen it shows. Some name a second acceptable first tool, with the reason (for example, `approve_report` needs a run ID that `get_report_status` finds first).
- `tool-choice.ts`: the case format (a Zod schema) and the scoring, shared by the script and the unit test.
- `manual-pass.md`: the same 30 requests as a table to fill in, per client.
- The scripts and question sets from steps 8 and 9 (`retrieval.json`, `score.ts` and others) are unchanged.

`npm run evals` (`scripts/evals.ts`) has two parts. Part 1 reads the tool definitions from the staging server's `tools/list`, sends each request to the Claude API (`claude-opus-5-5`) with those definitions, and scores the first tool the model chooses, without running anything. Part 2 sends the 8 read-only requests through the API's MCP connector with the staging server attached. Every tool is switched off in the toolset except the read-only ones, so no write can run. It writes a table to `evals/results/`. It needs `ANTHROPIC_API_KEY`, `STAGING_MCP_URL` and `STAGING_ACCESS_TOKEN` in `.dev.vars`. Without them it stops and points to the manual pass, as it did here. `npm run evals -- --check` checks the case file only, at no cost. It passed: 30 cases, 8 in the connector run.

`test/unit/eval-cases.test.ts` runs in the unit suite on every push. It checks that every case names a tool and a screen the server really has, and that the connector run uses only read tools. It also checks the scoring. The unit suite is now 9 files, 149 tests.

The overlaps I expect the results to show, to review once the manual pass is done:

- `get_sales_summary` and `answer_business_question` (top products, best customers).
- `start_sales_report` and `generate_sales_report` (both build a sales report).
- `list_recent_events` and `list_orders` ("what's new?").
- `open_order_form`, `add_to_draft` and `create_order` (three ways to place an order).
### Manual pass results

Typed by hand on 22 and 23 December 2026, signed in to both clients as the same admin of the same company. The full table, with the first tool for every request and how it was read (from the server's audit log and Workers Logs, not screenshots), is in `evals/manual-pass.md`.

| Client | First try | Final |
|---|---|---|
| claude.ai | 18 of 30 | 22 of 30 |
| ChatGPT | 16 of 30 | 29 of 30 |

What the results showed:

- **The expected overlaps mostly didn't cause trouble.** `get_sales_summary` and `answer_business_question` were both accepted and both clients picked one of them. `list_recent_events` was chosen for "what's new?" every time. The three ways to place an order worked: the form for "I want to place an order", `add_to_draft` for a draft, and `create_order` in ChatGPT once all details were given.
- **The real problem was tools called first that nobody asked for.** claude.ai called `get_company_settings` before the expected tool in tc-01, 20, 22 and 24, and `list_my_companies` in tc-24, 26, 27, 28, 29 and 30. Across both runs `get_company_settings` was called 29 times, and every call returned an error, because the staging company has no settings yet.
- **ChatGPT's first-try failures were a client step, not tool choice.** In 14 chats the Stockroom app wasn't attached to the message, so ChatGPT answered from general knowledge. With the app attached it chose the right tool in 13 of those 14.
- **Both clients asked before writing.** For tc-20, claude.ai asked in chat and never called `create_order`. ChatGPT asked too, then showed its own Allow card, then called it. Admin tools (`update_company_playbook`, `approve_report`, `invite_member`, `list_company_members`) were refused with 403 insufficient_scope, and ChatGPT showed Reconnect. That is the step 16 scope design working.
- **One case failed in both clients:** tc-28, changing the large-sale amount. Both read the settings first, and neither saved, because a first save needs all three settings.

### Tool-set review: what I decided

I reviewed the whole tool set against these results and decided each change myself.

1. **`get_company_settings` called first.** All 9 tools with money in their results ended with "Amounts are in your company's currency (get_company_settings names it)", and that pointer sent the model there first. Changed: the rule (`AMOUNTS_RULE` in `src/tool-result.ts`) no longer names the tool, except when the user asks which currency it is. And a company with no settings now gets a normal answer (`settings: null`) instead of an error, so claude.ai no longer shows "Failed".
2. **`list_my_companies` called first.** Its description said "Every other tool works only in that one company", which made the model check the company before admin work. Changed: it now says to use it only when the user asks about their company or role, and that every tool already checks both itself.
3. **`start_sales_report` and `generate_sales_report` overlap.** Both build the same report. Kept both, and each description now says when to use the other: a whole year for the board and admin approval is `start_sales_report`, any run of months or a progress screen is `generate_sales_report`. Removing one would have changed 12 files for a confusion seen in one case.
4. **The monthly target couldn't be found** (tc-22). It lives in the company-playbook skill, which the model didn't load. Changed: `get_company_settings` also returns `monthly_target` (still changed only with `update_company_playbook`), and `list_recent_events` says where it is.
5. **tc-28 can't save on an empty company.** The first save needs all three settings, so asking for the other two is right. No code change: `update_company_settings` now says to ask for the other two in one question. Before the rerun I set the staging company's settings once, so the eval tests a company set up like a real client's.

Not changed, but written down: in tc-16 claude.ai looked at the draft (`view_draft`) before adding to it. That is a sensible check, so I didn't change the tool.

`test/company.test.ts` now expects no error for a company without settings, and it has a new test for the monthly target. The typecheck and the unit suite (149 tests) pass.

Because descriptions changed, all 30 requests have to be run again in both clients after the next deploy, as `evals/manual-pass.md` says.

## Observability (prompt 5)

Where to look when something breaks is in `OBSERVABILITY.md`. What I added:

- **One structured line for every tool call.** It already existed as the `audit` log line from step 16 (tool, user ID, request, client, result and duration, never arguments or names). It now also carries `error_type` when a call fails: `unavailable`, `not_allowed`, `rate_limited`, `refused` or `exception`. That is enough to count failures by kind without reading any data (`errorTypeOf` in `src/call-guard.ts`). The audit table doesn't store it: it is for whoever fixes a fault, not for an auditor.
- **Failures as JSON.** `logFailure` printed `"create_order failed" {...}`, half text and half JSON. It is now one JSON object (`event: "failure"`), so Workers Logs can filter on `where` and `code`.
- **Workers Logs and traces** set out in full in `cloudflare.config.ts`: logs with invocation logs, traces, both at a sampling rate of 1 for now, and `redactQueryString`, because the OAuth pages carry codes and state in their URLs.
- **Custom spans** (`src/observability.ts`): `tool.call` around every tool call, with `db.transaction`, `queue.send` (audit, events, order imports) and `workflow.*` (create, get, status, send_event, terminate) nested under it. A span carries opaque IDs, counts and outcomes only, and a failed span records the error's class name and SQLSTATE, never its message. If the runtime has no tracing API (the local test runner may not), the work runs without a span instead of failing.

The manual pass already showed why this matters. The audit log alone couldn't say why a ChatGPT call left no row. The `mcp.request` lines in Workers Logs showed it was a 403 before the tool ran, or that no request arrived at all.

Tests: `test/unit/observability.test.ts` (7 tests: the error types, the span helper passing results and errors through, a failure line that is one JSON object without the error's message). The unit suite is now 10 files, 156 tests. The integration tests for audit, secrets, the database, reports, event delivery, bulk import and company settings pass (7 files, 137 tests). The spans will be seen in a real trace after the deploy in prompt 7.

## Architecture rules (prompt 6)

`ARCHITECTURE.md` has six rules, each proposed from what the code does today, and each decided by me:

1. Only `src/db.ts` opens a transaction or sets the tenant (`app.tenant_id`). The search setting `set_config('hnsw.iterative_scan')` in `src/search.ts` is allowed, because it isn't the tenant.
2. In `src/`, only `src/db.ts` imports the database driver. `scripts/` may, because it runs on my machine, not in the Worker.
3. KV keys and Durable Object names come only from `tenantKey` and `tenantObjectName`.
4. Each secret is read in one place: `BETTER_AUTH_SECRET` in `src/auth.ts`, `CONFIRMATION_HMAC_KEY` in `src/confirm.ts`, a Hyperdrive connection string in `src/db.ts`, and the eval keys never in `src/`.
5. `widgets/` never imports `src/`, and `src/` never imports `scripts/`, `test/` or `evals/`.
6. No Zod field named like a company or user ID (`orgId`, `user_id` and so on) outside `TenantEnvelope` in `src/tenant.ts`.

`scripts/check-architecture.sh` searches for each one and prints the rule, file and line of every break. It fails rather than passes if a folder or file is missing (tested by running it on a copy without `widgets/`: "FAIL [setup] the folder widgets/ is missing"), if a search errors, or if a rule's search no longer finds the code it is about. Its top comment lists what it can't catch, such as names built on another line, renamed fields and behaviour, and which tests cover those.

**The first run failed on code I hadn't changed:**

```
FAIL [rule 2] src/policies.ts:21:import type { Client } from "pg";
Architecture check FAILED. The rules are in ARCHITECTURE.md.
```

`src/policies.ts` imported the driver only for a type. I decided the code was wrong, not the rule: the same type is `Db` in `src/db.ts`, so it now imports that instead (`import type`, erased when compiled, so the scripts that load this file in Node still work). The rule and that fix are in separate commits.

**Then the check on purpose.** I added `import { Client } from "pg";` to the top of `src/sales-tools.ts`, without committing it, and ran the check:

```
FAIL [rule 2] src/sales-tools.ts:1:import { Client } from "pg"; // on purpose, to test the architecture check
Architecture check FAILED. The rules are in ARCHITECTURE.md.
```

It exited with 1. I undid the edit, and the check passed again: "Architecture check passed: 6 rules (ARCHITECTURE.md)."

## CI, deploy and the evidence in cf (prompt 7)

### CI

`.github/workflows/step-17-ci.yml` (at the repo root, because GitHub only reads workflows there) runs on every push and pull request that touches this step: `npm ci`, then `bash scripts/check-architecture.sh`, `npm run test:unit` and the retrieval set with the test embedder (`npm run eval:retrieval -- --embedder test --check`). It needs no secrets and no Neon branch, so a fork can run it as it is. The first run on my fork passed all three: "Architecture check passed: 6 rules (ARCHITECTURE.md).", "Test Files 10 passed (10)" and "At or above the recorded minimums for test-lexicon-v1: found 5, abstained 2."

The full suite stays on my machine, before each deploy, because it needs a Neon branch and takes over an hour (as decided in the test plan).

**Later: the isolation suites in CI too.** I changed that decision for the two suites that prove isolation. A second job, `tenant-isolation`, runs on every push (not on pull requests, so a fork's pull request never sees the secrets) and runs only `test/tenancy/` (cross-tenant and cross-user) on its own throwaway Neon branch, made and deleted by the same global setup as on my machine. It needs two repository secrets: `NEON_PROJECT_ID` and `NEON_API_KEY`, a **project-scoped** key that can reach only the `learn-mcp-2` project, not my other Neon projects. The `checks` job still needs no secrets.

Getting it green took three runs:

| Run | Result | What I changed |
|---|---|---|
| #4 | Cancelled at 30 minutes | GitHub's runner is far from the Neon branch (Singapore), so every query is slower than from my machine. Limit raised to 90 minutes, `--reporter=verbose` so a slow test is visible. I deleted the branch it left behind |
| #5 | 122 of 123 passed; one test timed out at 30 seconds | Its imports took longer than 30 seconds from the runner: `--testTimeout=120000` (2 minutes a test) |
| #6 | Passed: 123 of 123 in 37 minutes; `checks` passed in 34 seconds | One test ("answers Bob about Alice's report exactly as about an ID nobody has") passed on its retry (`retry x1`): a slow Neon connection, not a wrong answer. The run deleted its test branch itself |

### Before the deploy: the full suite

`npm test -- --maxWorkers=1` on 23 December 2026: 1,131 of 1,133 tests passed in 59 files (71 minutes). The 2 that failed, in `test/import-consumer.test.ts` and `test/report-workflow.test.ts`, failed on the network, not on a check: "Connection terminated unexpectedly" and "proxy request failed, cannot connect" from Neon, on both tries (the config retries once). I ran those two files again and all 70 tests passed, with no retry.

### Deploy

Staging `learn-mcp-step-17` (third Cloudflare account), version `3e295e9b`. The first `npm run deploy` uploaded the code but stopped while updating two queue consumers with Cloudflare error 10013 ("An unknown error has occurred"); the same deploy run again finished, with all five consumers. No secret, database or D1 change.

### Tool calls from both clients

From 15:24 to 15:56 (PKT) I sent requests from claude.ai and ChatGPT (the rerun in `evals/manual-pass.md`). The server logged **83 tool calls**: 68 from claude.ai and 15 from ChatGPT. The audit log has the same 83 rows. One more ChatGPT call (`update_company_playbook`) is in the logs only: it was refused with 403 for the missing admin scope before the tool ran, so no audit row was written.

### Logs

The tool calls, as `mcp.request` events (one per call, with the tool name and client):

```
npx cf o11y telemetry query --query-id calls --view events --limit 500 \
  --timeframe-from <ms> --timeframe-to <ms> \
  --parameters-filters '[{"key":"event","type":"string","operation":"eq","value":"mcp.request"}]'
```

The same filter with `"value":"audit"` gives one line per finished call, with `action`, `result`, `ms` and `error_type` when it failed. Live logs while testing: `npx cf observability tail --worker learn-mcp-step-17`.

### A trace

ChatGPT's tc-23 call, `generate_sales_report` (trace `f797ce06…`), fetched by its trace ID (`--parameters-filters` on `$metadata.traceId`) and drawn as a tree:

```
POST /mcp                                  2,539 ms
  d1_all, d1_all, d1_first                   216 ms   (the token checked in D1)
  connect                                    288 ms   (a database connection before the tool)
  tool.call  tool=generate_sales_report    2,034 ms   ok
    durable_object_subrequest                496 ms   (rate limit in UserState)
    db.transaction  database=HYPERDRIVE write=true   313 ms   ok
    workflow.get  workflow=sales-reports     905 ms   ok
    workflow.status                          212 ms   ok
    queue.send  queue=audit messages=1       361 ms   ok
```

What it shows: the report already existed (ChatGPT asked for the same months as claude.ai a few minutes earlier), so the tool found it with `workflow.get` and read its status instead of starting a second run. The slowest part is reaching the Workflow (905 ms), not the database.

### Metrics

Calls, average and p99 time per tool for the same window, from the `audit` lines:

```
npx cf o11y telemetry query --query-id metrics-by-tool --view calculations \
  --chart-type aggregate --ignore-series \
  --timeframe-from <ms> --timeframe-to <ms> \
  --parameters-filters '[{"key":"event","type":"string","operation":"eq","value":"audit"}]' \
  --parameters-calculations '[{"operator":"count","alias":"calls"},{"operator":"avg","key":"ms","keyType":"number","alias":"avg_ms"},{"operator":"p99","key":"ms","keyType":"number","alias":"p99_ms"}]' \
  --parameters-group-bys '[{"type":"string","value":"action"}]'
```

| Tool | Calls | Average | p99 |
|---|---|---|---|
| answer_business_question | 16 | 1,070 ms | 1,243 ms |
| get_company_settings | 12 | 1,296 ms | 2,355 ms |
| get_sales_summary | 10 | 1,198 ms | 1,489 ms |
| get_report_status | 10 | 875 ms | 1,078 ms |
| list_my_companies | 6 | 373 ms | 527 ms |
| list_orders | 5 | 1,337 ms | 1,372 ms |
| search_sales_policy | 4 | 2,045 ms | 2,764 ms |
| find_products | 3 | 2,786 ms | 2,897 ms |
| generate_sales_report | 3 | 1,726 ms | 1,829 ms |
| start_sales_report | 3 | 1,511 ms | 1,689 ms |
| submit_draft | 1 | 4,424 ms | 4,424 ms |

(8 more tools had one or two calls each.) Every call ended `ok` or asked for a confirmation; none failed. The slowest are the two search tools, which embed the question with Workers AI first, and `submit_draft`, which writes the order and empties the draft. `list_my_companies` is the fastest, because it reads only D1.

## Verification at four levels (prompt 8)

### Level 4: the business oracle

I wrote `verification/oracle.md` myself: 12 business questions about my seed data (a money total, a month series, top-N rankings, a single-day edge, an empty month and three questions as user B, who must see nothing of company A). I worked out every answer in a spreadsheet from a read-only export of the order lines (`verification/data/`), never from the server. `npm run verify:oracle` (`scripts/oracle-check.ts`) signs in as each test user (I sign in myself in the browser; the script never sees a password and asks for `stockroom:read` only), calls the tools over MCP and compares each structured result with `verification/oracle.json`.

| Run | Result | What it really was |
|---|---|---|
| 1 (23 December) | 10 of 13: cases 10, 11 and 12 (user B) showed company A's sales | **Not a leak.** The audit log showed all 13 calls ran as user A in company A, and D1 showed user B never signed in: the second private window shared the first one's sign-in, so "B" got A's token. The oracle and the server were right; the script was wrong, because it never checked who had signed in |
| 2 (24 December) | Stopped before any case: "the token for test user B works in Malik Faheem's company" | The new check worked. D1 showed a fresh sign-in, again as user A (the browser filled in A's email) |
| 3 (24 December) | **13 of 13 match** (`verification/oracle-results.md`) | A signed in, all windows closed, then B typed in by hand |

What I changed after run 1, in the script only (no server code): after each sign-in the script calls `list_my_companies` and stops with exit code 2 unless the token works in the company `oracle.json` names for that user. The lesson: a check that reports a cross-tenant leak must first prove it is asking as the right tenant, or it can raise a false alarm (or, worse, hide a real leak by asking as the wrong user).

## Reflection

- **What I learned:** I learned that a test can also be wrong, so I must check who is signed in before I say there is a bug.
- **What was hard and how I got past it:** The hardest part was the oracle showed company A's data to user B. I got past it by checking the audit log and adding a company check to the script.
- **What I will learn next on my own:** Next I will learn Playwright, to test widgets with a script.
