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
