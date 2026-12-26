# Step 18 notes: Deploying and testing

**Live server:** not deployed yet.

**Project defence:** to be recorded (step 18 ends milestone 5).

## Setting up (prompt 1)

Copied from `step-17-testing-and-observability` (code and config only, not its README, notes, screenshots, local secret files or its verification evidence: `VERIFICATION.md`, `verification/oracle-results.md`, `verification/browser/` and `evals/manual-pass.md`, which step 18 makes again for its own release). The oracle itself (`verification/oracle.md`, `oracle.json`, `data/`) was copied, because the release gate reruns it. Every `step-17` name was changed to `step-18`, including the oracle check's client ID document, and `compatibilityDate` was set to 2026-12-24. The account stays the third one, `learn-mcp-3`. Migrations were copied unchanged.

Step 18's own resources, none shared with an earlier step:

| Resource | Name | Status |
| --- | --- | --- |
| Worker | `learn-mcp-step-18` | made on the first deploy |
| D1 (sign-in data only) | `learn-mcp-step-18-auth` | made; sign-in migrations applied locally and at Cloudflare (18 tables) |
| KV (settings cache) | `learn-mcp-step-18-cache` | made |
| Queues | `learn-mcp-step-18-order-imports`, `-events`, `-audit`, each with a `-dlq` | made |
| Workflow | `learn-mcp-step-18-sales-report` | made on the first deploy |
| Neon, shared database | branch `step-18` of `learn-mcp-2`, from `step-17` | made |
| Neon, retail company | branch `step-18` of `stockroom-tenant-retail-2`, from `step-17` | made (by hand, in the Neon console) |
| Hyperdrive | `learn-mcp-step-18` and `learn-mcp-step-18-retail`, caching off, as `stockroom_connector` with a new password on each database | made (by me, in my own terminal, `npm run hyperdrive -- create`) |

The local secrets (`BETTER_AUTH_SECRET`, `CONFIRMATION_HMAC_KEY`) are newly generated in the git-ignored `.dev.vars`. The owner strings go in the git-ignored `.env.step-18`.

Both step-18 databases already had migrations 0001 to 0016 (`npm run db:migrate:step-18`: 0 applied).

Checks after the copy: `npm ci`, the typecheck, the architecture check ("6 rules"), the widget and skill builds and the unit suite (10 files, 156 tests) passed. The cross-tenant and cross-user suites (`npx vitest run --maxWorkers=1 --testTimeout=120000 test/tenancy/`) passed: 2 files, 123 of 123 tests, in 24 minutes, on their own throwaway Neon branch, which they deleted. The full suite runs again before the first deploy.

**Neon's limit of 10 branches.** `learn-mcp-2` now has 7 (production and steps 13 to 18), plus one throwaway branch during each test run. Steps 19 and 20 need one each, so staging and production databases for this step can't be more branches of this project: that is for the production plan (prompt 2).

## The production plan (prompt 2)

`plan.md` sets out three environments: dev on my machine, staging (`learn-mcp-step-18-staging`) and production (`learn-mcp-step-18`). Each has its own D1, KV, queues, Workflow, Durable Objects, Hyperdrive, Neon databases and secrets. I approved it on 2026-12-24 with no custom domain: I don't own one, so production stays on workers.dev, and the config is ready for a domain if I get one.

## Environments in the config (prompt 3)

- **One switch on `mode`.** `cloudflare.config.ts` takes `development`, `test`, `staging` and `production`, and any other mode stops with an error (I checked `--mode qa`). The names and IDs of the two deployed environments are in `environments.ts`, and every queue and Workflow name is built from the Worker's name, so no staging binding can point at a production resource.
- **Queues by their ending.** The queue handler now picks a consumer by the ending of the queue's name (`src/queues.ts`), so the same code consumes `learn-mcp-step-18-audit` and `learn-mcp-step-18-staging-audit`.
- **Scripts.**
  - `deploy:staging` and `deploy:production` run `cf deploy --mode <env>`.
  - `build:staging` and `build:production` run `cf build --mode <env>`, and `deploy:prebuilt` runs `cf deploy --prebuilt` for CI, which deploys exactly the build it made.
  - The database scripts have `:staging` and `:production` versions; the `:step-18` ones became `:production`.
- **Staging resources made at Cloudflare:**
  - D1 `learn-mcp-step-18-staging-auth`;
  - KV `learn-mcp-step-18-staging-cache`;
  - six queues `learn-mcp-step-18-staging-{order-imports, order-imports-dlq, events, events-dlq, audit, audit-dlq}`.

  Its two Hyperdrive configs wait for the new Neon project. Until they exist, `cf build --mode staging` stops and names the command that makes them.
- **No secret committed.**
  - Secrets stay in git-ignored files (`.dev.vars`, `.env`, `.env.step-18`, `.env.step-18-staging`, `.env.step-18-dev`) and at Cloudflare.
  - Staging gets its own `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY` at its first deploy.
- **Checks:**
  - typecheck passed;
  - the architecture check passed (6 rules);
  - unit tests passed, 162 of 162, with a new `test/unit/environments.test.ts`;
  - `cf build --mode production` and `cf deploy --prebuilt --dry-run` passed, and showed the same bindings as before.
- The integration tests for the queues and the Workflow (`import-consumer`, `report-workflow`, `audit`, `event-delivery`) passed 116 of 118. The 2 failures were both "proxy request failed, cannot connect", a network error to Neon. I ran those 2 tests again on their own and both passed.

### Staging and dev databases

- **The new Neon branches:**
  - I made a new Neon project, `learn-mcp-step-18-envs`. Its default branch is staging's shared database, and its `dev` branch is dev's.
  - In `stockroom-tenant-retail-2` I added the branches `step-18-staging` and `step-18-dev`.
  - The owner strings are in the git-ignored `.env.step-18-staging` and `.env.step-18-dev`.
- **Migrations:**
  - `db:migrate:staging` and `db:migrate` applied all 16 migrations to the new shared databases.
  - The retail branches already had them, because they were made from `step-18`.
- **Connector passwords:** `db:connector:staging`, `db:connector:retail:staging`, `db:connector` and `db:connector:retail` set a new password for `stockroom_connector` on each branch. Each branch has its own copy of the role, so production's password did not change.
- **Sign-in database:** `auth:migrate:staging` made the 18 sign-in tables in staging's D1.
- **Data copied from production:**
  - The retail branches were made from `step-18`, so they started with its rows: one company's demo data (60 orders, 131 order lines, 8 customers, 11 products and 4 categories).
  - The plan says each environment starts empty.
  - Staging and dev can't reach these rows, because their tenant tables send no company to them.
- **Hyperdrive:** I ran `npm run hyperdrive:staging -- create` and `-- create RETAIL` in my own terminal, because they hold a password. Claude put the two IDs (not secrets) in `environments.ts` under staging. `cf build --mode staging` now builds, and a dry-run deploy lists only staging resources: its own Worker, KV, queues, D1 and both Hyperdrive configs. The typecheck and 162 unit tests pass.
- **Demo data decision:** I left the copied demo rows in the retail staging and dev branches. They are fictional and no staging or dev user can reach them.
- **First staging deploy (2026-12-24):**
  - Staging is live at https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev/mcp (version `0740b952`).
  - It has its own `BETTER_AUTH_SECRET` and `CONFIRMATION_HMAC_KEY`, made at random for staging. They went in through `--secrets-file` from a temporary file deleted right after; no value is in the repo or the chat.
  - The deploy lists only staging resources.
  - `/mcp` without a token answers 401 and points to staging's own protected-resource metadata. Its sign-in server's issuer is staging's `/api/auth`, not production's.

## CI/CD (prompt 4)

The workflow is `.github/workflows/step-18-ci.yml`. It grows step 17's checks into a release pipeline.

| When | Job | What it does |
|---|---|---|
| Every push and pull request | `checks` | Typecheck, the architecture check, the unit tests, the retrieval set with the test embedder, and a check of the 30 tool-choice cases. No secrets. |
| Every push | `tenant-isolation` | The cross-tenant and cross-user suites on their own Neon branch, as in step 17 (about an hour). |
| Push to `main` | `build` | `cf build --mode staging` and `cf build --mode production`, each output kept as an artifact. No Cloudflare token: the names and IDs come from `environments.ts`, and the output holds bindings, never a secret. |
| After `build` | `deploy-staging` | `cf deploy --prebuilt` of the staging build, then `npm run smoke:staging`. |
| After staging and `tenant-isolation` | `release-gate` | `npm run release:gate`: blocks production if tool choice dropped. |
| After the gate | `deploy-production` | Waits for my approval in the `production` GitHub Environment, then `cf deploy --prebuilt` of the production build from the same run, then `npm run smoke:production`. |

**Built once.** Production gets the output built from the same commit that went to staging, not a new build, and each deploy's message names the commit.

**The release gate (`scripts/release-gate.ts`).** I have no Claude API credits, so it has two ways to measure tool choice:

- **Automated:** if the repository secrets `ANTHROPIC_API_KEY` and `STAGING_ACCESS_TOKEN` are set, it runs `npm run evals` against staging and blocks if part 1's pass rate is below the one in `evals/release-baseline.json`. `scripts/evals.ts` now also writes its totals as JSON for this. The access token lasts a short time, so it must be fresh for each release.
- **By hand (what I use):** it reads `evals/release-pass.json`, my totals from typing the 30 requests into claude.ai and ChatGPT against staging. It blocks if:
  - the file is missing or not committed;
  - either client's Final total is below the baseline (step 17's Final: claude.ai 22 of 30, ChatGPT 29 of 30);
  - a file that shapes what the model sees (a `src/` file with `registerTool(`, `description:` or `.describe(`, or `evals/tool-choice.json`) changed in a later commit, because then the pass measured different tools.
- The baseline may only go up after a release that did better, never down to let a release through.

**Smoke check (`scripts/smoke-check.ts`).** After each deploy, without signing in, it checks three things:

- `/mcp` answers 401;
- it points to that environment's own metadata and sign-in server;
- the sign-in server answers.

It reads no data.

**What I checked:**

- The typecheck, the architecture check (6 rules) and `npm run evals -- --check` (30 cases) pass.
- `cf workers types` and `cf build --mode staging` work with a fake Cloudflare token, so CI needs no token for them.
- The staging build output has bindings only, no secret.
- `npm run smoke:staging` passes. `npm run smoke:production` fails with 404, because step 18's production Worker isn't deployed yet.
- The release gate blocks with no `release-pass.json`, with an uncommitted one, with more passes than requests and with a bad date. In a throwaway clone of the repo it also:
  - blocked a Final below the baseline (21 of 30);
  - passed a good one;
  - blocked again after a commit changed `src/sales-tools.ts`.
- The workflow YAML parses, with the job order above.

**Where it departs from plan.md (approved on 2026-12-24, and plan.md section 7 updated):** plan.md section 7 says the migrations for staging run first in CI. They don't. Running them in CI would put each database's owner connection string into GitHub. Instead I run `npm run db:migrate:staging` (and `auth:migrate:staging`) from my machine before merging, and `:production` before approving production. The release checklist (prompt 6) will list it.

**Done by hand on 2026-12-24, before the first CI deploy:**

- A Cloudflare API token for account learn-mcp-3 only, saved straight into the GitHub secret `CLOUDFLARE_API_TOKEN`, never into chat. Its permissions: the "Edit Cloudflare Workers" template plus D1, Queues and Hyperdrive Edit.
- The secret `CLOUDFLARE_ACCOUNT_ID`.
- The GitHub Environments `staging` (no rules) and `production`, with me as required reviewer and only `main` allowed to deploy.
- In `production`, "Prevent self-review" is off, because I am the only reviewer, and "Allow administrators to bypass" is off, so every production deploy waits for my approval.
- The token is named `learn-mcp-step-18-ci` and expires on 24 March 2027. I will make a new one before then and update the secret. It has no zone permissions, because I have no domain.

**First CI run (2026-12-24, run 51620372928):**

- Passed:
  - `checks` (39 s);
  - `tenant-isolation` (37 min 39 s, every cross-tenant and cross-user test passed);
  - `build` (23 s);
  - `deploy-staging` (37 s, with the smoke check).
- Staging now runs version `de503942`, deployed by CI, so the token's permissions are enough.
- `release-gate` **failed as it should**: `evals/release-pass.json` didn't exist yet. So `deploy-production` never started.
- The run warned that `upload-artifact@v4` and `download-artifact@v4` still target Node.js 20. They are now `upload-artifact@v6` and `download-artifact@v7`, the first versions that run on Node.js 24, without v8's new digest rules.
- The gate's message names `evals/manual-pass.md`, which step 18 didn't have, because step 17's held its results. It now has a blank one: the 30 requests, with how to run them and how to fill `release-pass.json`.

**The first production deploy** of step 18 needs the production Worker's own secrets, so it is done once from my machine with `--secrets-file`, like staging. CI's later production deploys keep those secrets.

## Cross-client test plan (prompt 5)

`TEST-PLAN.md` is a markdown checklist of all 30 tools and the 4 widgets, each with a request to type, the expected tool and result, and a box for claude.ai, Claude Desktop and ChatGPT.

- **The tools by group:** 14 read, 6 write and 8 admin.
- **Confirmations:** the 6 tools that confirm first are `clear_draft`, `add_policy_document`, `bulk_import_orders`, `approve_report`, `invite_member` and `remove_member`.
- **Admin scope:** admin tools are expected to be refused with `stockroom:admin` first, and to work after the client reconnects with that scope (step 16).
- **Member rows:** invite and remove run once, in one client, because they change the company.
- **Where the ticks go:** each run is ticked in a copy, `test-runs/<environment>-<date>.md`, and checked against `audit_log` and Workers Logs, not screenshots.
- **When it runs:** on staging before each production release, then on production for `claude.png` and `chatgpt.png`.

### First run, on staging (24 to 26 December 2026)

Record: `test-runs/staging-2026-12-24.md`. Staging version de503942, deployed by CI. Test user A in one company; test user B (`userb@example.com`) joined and was removed. Claude checked every row against `audit_log` (read-only) and Workers Logs, and checked the database where a row changes data.

| Client | Result |
|---|---|
| claude.ai | Sections 1 to 6 passed. The first admin call got 403; after reconnecting, the token carried `stockroom:admin` |
| Claude Desktop (installed for this run) | Sections 1 to 5 passed, and the member list. It shares claude.ai's connector, so audit_log shows the same client ID |
| ChatGPT | Every tool passed except the 8 admin tools. ChatGPT never asks for the admin scope, so those are refused with 403 each time |

All 4 widgets showed in all three clients. The order form could call `create_order` from inside the widget in each of them.

**What the run taught me:**

- **ChatGPT has no step-up.** Its Reconnect asks for the same first scopes. So does disconnecting and connecting the app again. The sign-in database shows ChatGPT's tokens with read, write and events only. The server is right to refuse; the gap is the client's (also seen in step 17).
- **The plan had four wrong expectations, not the server.** I corrected all four in `TEST-PLAN.md`:
  - a new policy needs no confirmation, only replacing one does;
  - a member invitation needs no confirmation, only an admin invitation does;
  - the member list shows members, not pending invitations;
  - "B's next call is refused" is proven by `test/company.test.ts`, as B has no client.
- **Later clients need new values.** Otherwise the model sees the setting is already right and writes nothing. That is right, but it tests nothing.
- **Two findings for REVIEW.md (prompt 6):**
  - `compare_designs` says "The total is the same in both designs", which stops being true once new orders exist. Claude in Desktop and ChatGPT both caught it.
  - A report waiting for approval keeps its old figures, and asking again returns it unchanged.
