# Verification: step 17

The evidence that this server works, at the four levels of [docs/agentic-app-verification.md](../docs/agentic-app-verification.md).

- **Code verified:** the server's source and widgets as of commit `9346f39`. Nothing in `src/`, `widgets/`, `skills/`, `migrations/` or `cloudflare.config.ts` has changed since; later commits add only tests, CI, notes and the verification scripts. This file belongs to the commit tagged `step-17-done`.
- **Deployed:** `https://learn-mcp-step-17.learn-mcp-3.workers.dev/mcp`, version `3e295e9b-9fa2-4c21-a960-d8046f97a539`, on the `step-17` Neon branch.
- **Test users:** A, an admin of "Malik Faheem's company" (62 orders, December 2025 to December 2026), and B, an admin of "faheem's company" (no orders, customers or products). Both are test accounts in test companies; no real customer data.
- **Dates:** 22 to 24 December 2026.

## The four levels

| Level | What I checked | How | Result |
|---|---|---|---|
| 1. Source code | Types, and the architecture's boundaries (only the tenant module opens a transaction or sets the tenant, tools never import the database driver, and the other rules in `ARCHITECTURE.md`) | `npm run typecheck`; `bash scripts/check-architecture.sh`, also in CI on every push | Typecheck passed. "Architecture check passed: 6 rules (ARCHITECTURE.md)." |
| 2. Automated tests | Unit suite (no network), the full suite over MCP with real tokens, the isolation suites, the retrieval set, tool choice | CI `checks` job on every push; the full suite on my machine before the deploy; CI `tenant-isolation` job on its own Neon branch; the 30 tool-choice requests by hand in both clients (`evals/manual-pass.md`) | Unit suite 10 files, all passed. Full suite 1,131 of 1,133 (the 2 failures were Neon connection drops; both files rerun: 70 of 70). Isolation suites 123 of 123 in CI run #6. Retrieval set at or above its minimums. Tool choice, final: claude.ai 22 of 30, ChatGPT 29 of 30 |
| 3. The running app in a browser | The widgets real users see, for the oracle questions that show one | Claude in Chrome driving claude.ai in my own Chrome, connector signed in as user A by me (`verification/browser/`); case 6 again in ChatGPT, asked by me | claude.ai: 3 of 3 widgets match the oracle: case 2 (monthly sales chart), case 4 (top 5 products chart), case 6 (orders table), no console errors. ChatGPT: case 6 matches too |
| 4. Business answers | 12 questions (13 calls) about my seed data, answered by me in a spreadsheet from a raw export, never from the server | `npm run verify:oracle`: calls the tools over MCP as users A and B with read access only, compares each structured result with `verification/oracle.json` | 13 of 13 match (`verification/oracle-results.md`), including the three questions B asks that must show nothing of company A |

## What failed, and what I changed

| What failed | Why | What I changed |
|---|---|---|
| First oracle run: 10 of 13, and B's three cases showed company A's sales | Not a leak. The audit log showed every call ran as user A, and D1 showed user B never signed in: the second private window shared the first one's sign-in. The oracle and the server were right; the script never checked who it was | `scripts/oracle-check.ts` now calls `list_my_companies` after each sign-in and stops before any case if the company is not the one `oracle.json` names. On the next run it did stop, because the browser had filled in A's email again; on the run after that, 13 of 13 |
| The oracle script first asked for read, write and events | The SDK asks for every scope the server suggests | It asks for `stockroom:read` only |
| CI isolation job: cancelled at 30 minutes, then one test timed out at 30 seconds | GitHub's runner is far from the Neon branch, so every query is slower than from my machine | 90 minutes for the job, 2 minutes a test. Run #6 passed in 37 minutes |
| Manual pass: tools called first that nobody asked for (`get_company_settings`, `list_my_companies`) | Their descriptions invited it | Tool descriptions changed (`aaef0cd`); the rerun of the 7 changed cases improved claude.ai from 4 to 5 of 7 |
| Full suite: 2 of 1,133 tests | Neon connection drops on both tries | Nothing in the code; both files rerun cleanly |

No server code was changed because of a level 3 or level 4 check.

## What this does not prove

- **Not every answer.** The oracle covers 12 questions about one seed company. A wrong answer to a question I did not ask, or a bug that shows only with other data (many more orders, other currencies, refunds), would not be caught.
- **Not every widget figure.** The monthly chart's bars carry no numbers, so I matched its total and the four months Claude named; the other seven months were compared only by bar height. The order form and task-status widgets were not in any oracle question.
- **Not company B in the browser.** B's cases were checked over MCP (level 4) and in the isolation suites (level 2), not in claude.ai, which would mean connecting the connector again as B.
- **Not ChatGPT at levels 3 and 4, beyond one case.** In ChatGPT only case 6 was checked, by hand, and its console was not read; ChatGPT was otherwise covered by the manual tool-choice pass.
- **Not the automated eval.** `npm run evals` is written but never ran, because I have no Claude API credits; the tool-choice figures come from the manual pass.
- **Not load or long-running behaviour.** Every check was a handful of calls by two users. Rate limits under real traffic, queue backlogs and slow Neon connections were not tested.
- **Not security against a determined attacker.** The isolation suites test the cases I thought of (guessed IDs, cursors, other users' drafts and tokens); they do not prove there is no other way in.
- **Not after the next change.** This is true for version `3e295e9b` today. Step 18 runs levels 3 and 4 again before each release.
