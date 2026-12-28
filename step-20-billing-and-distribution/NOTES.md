# Step 20 notes: Billing and distribution

**Live server:** not deployed yet (prompt 7). It will be https://learn-mcp-step-20.learn-mcp-3.workers.dev/mcp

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
