# Changelog: Stockroom sales assistant (learn-mcp-step-19)

Newest release first. How entries are written: `RELEASE.md`, section 2.

## Unreleased: 1.1.0 (step 19)

Commit and Worker version: filled in when released.

**Changed**
- The server is `learn-mcp-step-19`, with its own D1, KV, queues, Workflow, Hyperdrive configs and Neon branches; nothing is shared with step 18.
- One deployed environment, production. Step 18's staging environment and its scripts are gone (`environments.ts`), and `npm run dev` uses the step-19 Neon branches.
- The eval variables are `MCP_URL` and `MCP_ACCESS_TOKEN` (they were `STAGING_MCP_URL` and `STAGING_ACCESS_TOKEN`).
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
