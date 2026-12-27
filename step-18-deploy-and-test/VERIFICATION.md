# Verification: step 18, release 1.0.0

This file holds the evidence that release 1.0.0 works, at the four levels of [docs/agentic-app-verification.md](../docs/agentic-app-verification.md). The release gate (`RELEASE.md`, section 3) reruns levels 3 and 4 on staging before every production release, and this file is updated for the commit being released.

## What was checked

- **Code verified:** the server's source and widgets as of commit `b800cd7`. Nothing in `src/`, `widgets/`, `skills/`, `migrations/`, `db/`, `cloudflare.config.ts` or `environments.ts` changed after it. Later commits add only this file, the browser screenshots, the oracle data for staging and notes.
- **Deployed (staging):** `https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev/mcp`
  - Version `bf153d48-5dbc-484c-b727-c53c50b99b2f`
  - Deployed by CI run 52078348084 from `b800cd7` at 08:01 UTC on 27 December 2026
  - Runs on the staging Neon branch, D1 and KV. Staging shares no data with development or production (six separate IDs in `environments.ts`)
- **Released (production):** `https://learn-mcp-step-18.learn-mcp-3.workers.dev/mcp`
  - Version `65a2be56-7926-48a9-9ac0-8c1ce1f1c093`, deployed in full from my machine on 27 December 2026 from commit `4b4399f`. Its server source is the same as `b800cd7`. In between, only the verification evidence, `scripts/oracle-check.ts`, `REVIEW.md` and `CHANGELOG.md` changed.
  - `smoke:production` passed. The test plan then ran in production in claude.ai and ChatGPT (`test-runs/production-2026-12-27.md`). The browser check and the oracle were not rerun there: the release gate runs them on staging.
  - The commits after it change no server file. `scripts/rollout.ts` (REVIEW.md, finding 9) is release tooling, not deployed.
- **Test users:** two test accounts in test companies, with no real customer data.
  - **User A:** an admin of "Malik Faheem's company". It has the seed orders from December 2025 to November 2026, plus 19 order lines from 20 to 27 December 2026 made during the manual pass.
  - **User B:** an admin of "User B's company", which has no orders, customers or products.
- **Date:** 27 December 2026.

## The four levels

| Level | What I checked | How | Result |
|---|---|---|---|
| 1. Source code | Types, and the boundaries in `ARCHITECTURE.md` | `npm run typecheck`; `bash scripts/check-architecture.sh`, also run by CI's `checks` job on every push | Typecheck passed. "Architecture check passed: 6 rules (ARCHITECTURE.md)." Both also passed in CI run 52078348084 |
| 2. Automated tests | <ul><li>The unit suite (no network)</li><li>The isolation suites (cross-tenant and cross-user) on their own Neon branch</li><li>Tool choice</li></ul> | <ul><li>CI `checks` job, and on my machine</li><li>CI `tenant-isolation` job</li><li>The 30 tool-choice requests typed by hand in claude.ai and ChatGPT against staging (`evals/manual-pass.md`, `evals/release-pass.json`), checked by `npm run release:gate`</li></ul> | <ul><li>Unit suite: 12 files, 164 of 164 passed, in CI and on my machine</li><li>Isolation suites: 2 files, 123 of 123 passed in CI run 52078348084 on `b800cd7` (32 minutes, on the run's own Neon branch)</li><li>Tool choice, final: claude.ai 26 of 30, ChatGPT 29 of 30, both at or above the baseline (22 and 29). "Release gate passed (manual pass)." on my machine and in CI's `release-gate` job of the same run</li></ul> |
| 3. The running app in a browser | The widgets real users see, for the oracle questions that show one | Claude in Chrome driving claude.ai in my own Chrome. The staging connector was signed in as user A by me (`verification/browser/`) | 3 of 3 widgets match the oracle: case 2 (monthly sales chart), case 4 (top 5 products chart) and case 6 (orders table). No console errors |
| 4. Business answers | 12 questions (13 calls) about my seed data. I answered them in a spreadsheet from a raw export, never from the server | `STAGING_MCP_URL=<staging>/mcp npm run verify:oracle`. It calls the tools over MCP as users A and B with read access only, and compares each structured result with `verification/oracle.json` | 13 of 13 match (`verification/oracle-results.md`, 08:22 UTC, version `bf153d48`). This includes the three questions B asks, which must show nothing of company A |

### The manual pass and this version

The manual pass was typed against version `de503942`, which was built from `b9d9cc1`. Between that build and `b800cd7`:

- **What changed:** only finding 1's fix in `src/compare-designs.ts`. It is result text in a file with no tool registration or description.
- **Why the pass still counts:** the release gate checks that no tool description, schema or the tool-choice set changed after the pass was recorded.

## What failed, and what I changed

| What failed | Why | What I changed |
|---|---|---|
| CI started no run for the pushes of `6420ea1` and `b800cd7` | GitHub had disabled Actions on my fork ("Workflows on this fork have been disabled") | <ul><li>I enabled Actions on the fork</li><li>A `workflow_dispatch` trigger now lets me start the run by hand</li><li>Run 52078348084 started on `b800cd7`</li></ul> |
| The oracle script expected company names that staging doesn't use | Staging's test companies have their own names | <ul><li>`verification/oracle.json` now has a `companiesOn` entry for the staging host</li><li>`scripts/oracle-check.ts` uses it, so the name check before each case still stops a run made as the wrong user</li><li>The answers didn't change</li></ul> |
| Staging has 19 December order lines that the seed didn't have | The manual pass created orders on staging | <ul><li>A raw export of staging (`verification/data/staging-company-a-order-lines.csv`) shows the 131 lines up to 30 November are the same as the seed, order numbers included</li><li>No question covers December, and case 7 (the biggest order) is unchanged, because the largest December order is 8,250.00</li><li>Company B's export is empty</li></ul> |
| The first two browser tries of case 2 answered from another learner's server | In claude.ai my staging connector was switched off and another learner's "step 18 staging" connector was on | <ul><li>Nothing from those tries is kept</li><li>With my approval, my connector was switched on and the other off, and all three cases were asked again in new chats</li><li>Before a browser check, I now look at which connectors are on and at the connector name on each widget</li></ul> |
| compare_designs said the totals are the same in both designs | `staging.flat_sales` is a frozen copy, so the totals differ once orders are added | <ul><li>Fixed in `b800cd7`, with a unit test (REVIEW.md, finding 1)</li><li>Levels 3 and 4 ran after this fix was on staging</li></ul> |

No server code changed because of a level 3 or level 4 check.

## What this does not prove

- **Not every answer.** The oracle covers 12 questions about one seed company. It wouldn't catch a wrong answer to a question I didn't ask, or a bug that shows only with other data.
- **Not every widget figure.** The monthly chart's bars carry no numbers. I matched its total and the seven months Claude named, and compared the other four only by bar height. The order form and task-status widgets were not in any oracle question.
- **Not company B in the browser.** B's cases were checked over MCP (level 4) and in the isolation suites (level 2), not in claude.ai.
- **Not ChatGPT at levels 3 and 4.** ChatGPT was covered by the manual tool-choice pass and the cross-client test plan on staging, not by the oracle questions.
- **Not production.** Every check here ran on staging. Production gets its own smoke check and the test plan after its first deploy (`RELEASE.md`, sections 3 and 5). Its screenshots are `claude.png` and `chatgpt.png`.
- **Not load, long-running behaviour or a determined attacker.** Every check was a handful of calls by two users. The isolation suites test the cases I thought of.
- **Not after the next change.** This is true for version `bf153d48` today. The next release runs levels 3 and 4 again.
