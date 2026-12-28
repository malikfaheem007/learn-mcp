# Step 19 notes: Generative UI, an intent-driven sales dashboard

**Live server:** not deployed yet. It will be https://learn-mcp-step-19.learn-mcp-3.workers.dev/mcp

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
