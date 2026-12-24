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
