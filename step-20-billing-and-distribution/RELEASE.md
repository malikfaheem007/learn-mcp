# Releasing Stockroom to production

The checklist I follow for every production release of this server, step 18, prompt 6. It carries out section 7 of the approved plan (`plan.md`). Nothing here deploys anything by itself: production changes only when I approve the `deploy-production` job in GitHub, or, for the very first release, when I ask for the deploy from my machine.

A release is one commit on `main`, built once by CI and deployed to staging and then production from the same build (`cf deploy --prebuilt`). Production never gets a commit that staging did not run.

> **Steps 19 and 20: one deployed environment.** This checklist was written for step 18's staging and production. Step 20, like step 19, deploys only production, `learn-mcp-step-20` (`environments.ts`), because the third Cloudflare account has no Hyperdrive room for a staging copy. Until a staging environment exists again, the checks this page runs "on staging" run on my machine (`npm run dev`) and on production right after a gradual rollout starts (section 5), and `--env=staging` commands don't apply.

## 1. Versioning

- **The release version** is the `version` in `package.json`, in `MAJOR.MINOR.PATCH` form:
  - PATCH: a fix that changes no tool, schema or widget;
  - MINOR: a new tool, field or widget that older clients can ignore;
  - MAJOR: a tool removed or renamed, a field made required, or anything a connected client must change for.
  The first production release is `1.0.0`.
- **The version is bumped in its own commit**, together with the `CHANGELOG.md` entry, so the release commit says what it ships.
- **Every deployed Worker version carries the commit.** CI already deploys with `--message "commit <sha>"`, so Workers > Deployments shows which commit is live. From the second release on (section 5) it also gets `--tag v<version>`.
- **The MCP server's own version** (`new McpServer({ version })` in `src/index.ts`) stays `1.0.0` until a release needs a server change anyway: `src/index.ts` registers tools, so editing it alone would make the manual tool-choice pass count as stale (`scripts/release-gate.ts`).

## 2. Changelog

`CHANGELOG.md`, newest release first. Each entry has the version, the date, the commit, the Worker version ID once deployed, and four short lists: **Added**, **Changed**, **Fixed**, **Data and migrations** (with "none" written out when empty). An entry is written under "Unreleased" while the work is in progress and gets its version and date in the release commit.

## 3. Before production: the release gate

All of these must be true for the commit being released. Any one that is not is a blocking finding in the review (section 4).

| # | Check | Where it runs | Pass when |
|---|---|---|---|
| 1 | Typecheck, architecture check, unit tests | CI `checks`, every push | green |
| 2 | Cross-tenant and cross-user suites on their own Neon branch | CI `tenant-isolation` | green, for this commit |
| 3 | Staging migrations | my machine: `npm run db:migrate:staging` and `npm run auth:migrate:staging` | "nothing to apply" before the deploy, or applied before it |
| 4 | Staging deploy and smoke check | CI `deploy-staging`, `npm run smoke:staging` | green; the staging Worker's version message names this commit |
| 5 | Tool choice | CI `release-gate`: the Claude API eval when the key is set, otherwise `evals/release-pass.json` | neither client below `evals/release-baseline.json`, and no tool file changed since the pass was recorded |
| 6 | **Oracle comparison on staging** (level 4) | my machine: `MCP_URL=<server>/mcp npm run verify:oracle`, signed in by me as the staging test users | every case matches `verification/oracle.json` with the match rule in `verification/oracle.md` |
| 7 | **Browser check on staging** (level 3) | Claude in Chrome driving claude.ai with the staging connector, signed in by me as user A | each oracle case that shows a widget shows the oracle's figures, with no console error; screenshots in `verification/browser/` |
| 8 | `VERIFICATION.md` | the step folder | written for this commit and this staging version: all four levels, what failed, what it does not prove |
| 9 | `REVIEW.md` review of this release | the step folder | no blocking finding open; every important finding fixed or accepted by me in writing |
| 10 | Production migrations | my machine: `npm run db:migrate:production` and `npm run auth:migrate:production` | applied before I approve; a migration must work with both the old and the new code (add, never rename or drop in the same release) |

**Oracle data on staging.** The oracle's answers come from my own spreadsheet of company A's order lines, never from the server. Staging has its own copy of company A, plus the orders that testing added. Before the first staging run I export staging's order lines read-only (no sums) and check in my spreadsheet whether the months the oracle asks about are unchanged. If they are, the answers stand; if not, I work out the changed answers again myself before comparing.

**After each fix** the checks the fix touches run again (a tool description change means the 30 manual requests again; a data change means the oracle again), and `VERIFICATION.md` and the review are updated before I approve.

## 4. Review and approval

1. Claude reviews the release against `REVIEW.md` and writes the findings in the review section there, each marked blocking, important or minor, with the file and line.
2. Blocking findings are fixed (or the release is dropped). Each fix goes through the gate again.
3. I read the review and `VERIFICATION.md`, then press **Approve and deploy** on the `deploy-production` job in GitHub (Actions, the run for this commit, "Review deployments"). Nobody else can, and Claude never does.

## 5. Gradual rollout

A Worker can run two versions at once and split the traffic between them, so a bad release reaches only part of the requests first.

- **First release (1.0.0): no split.** There is no earlier production version to fall back to. The first deploy is from my machine with the production secrets (`--secrets-file`, a temporary file deleted right after), as decided in prompt 4; later releases go through CI.
- **Later releases** (approved 2026-12-27, `plan.md` section 7), with `scripts/rollout.ts`:
  1. After my approval, CI runs `node scripts/rollout.ts start --env=production --percent=10`: it uploads the build as a new version without traffic (`cf workers versions create --prebuilt --tag v<version> --message "commit <sha>"`), then splits the traffic 10% new, 90% current (`cf workers deployments create --strategy percentage`).
  3. I watch section 7 for **30 minutes** (or until each client has made a handful of calls through it).
  4. If nothing is wrong, I ask Claude to run `node scripts/rollout.ts finish --env=production` (100% to the new version). If anything is wrong: roll back (section 6). `rollout.ts status` shows the split at any time.
- **Why it is safe to split here.** The server is stateless (`createMcpHandler`, no session), so a client whose calls land on two versions sees no broken session. Per-user and per-company state lives in Durable Objects and Neon, which both versions share, so a release that changes their data shape is not split: it ships its data change first (section 3, check 10) and then 100% at once.
- **What a split can't do.** A new Durable Object class or a lifecycle change is not applied by `versions create`; such a release deploys with a full `cf deploy`.

## 6. Rollback

- **When:** a gate check fails after the deploy, a client reports a wrong answer, or section 7 shows errors or refusals that the release brought.
- **How:**
  1. See what is live and what was before: `node scripts/rollout.ts status --env=production` (or Workers > learn-mcp-step-20 > Deployments).
  2. Send all traffic to the previous version: `node scripts/rollout.ts rollback --env=production`, which runs `cf workers deployments create` with that version at 100%. (`rollout.ts to --version=<id>` picks a version by hand.)
  3. Check: `npm run smoke:production`, then one read tool in claude.ai.
  4. Write it in `CHANGELOG.md` under the release ("rolled back on <date>: <reason>") and open the fix as a normal release.
- **Secrets:** a rollback is refused when a secret changed after the old version (`--bypass-deployment-checks` overrides it). I don't override it without knowing which secret and why: the old version would run with the new value.
- **Data:** a rollback changes code only. That is why migrations only add (section 3, check 10): the previous version must still work on the new schema. A migration is never rolled back by hand in production.
- **Practice:** rehearsed on staging, where a mistake costs nothing (see `NOTES.md`, practice rollback).

## 7. What to watch after a release

For the first 30 minutes after a deploy (and after each step of a gradual rollout), from Workers Logs (`cf o11y telemetry query`) and the audit log, filtered to the new version:

| Signal | Where | Worry when |
|---|---|---|
| Errors from `tools/call` | Workers Logs, `event = mcp.request`, outcome error, by tool | any tool that had none before, or more than a few in total |
| 401 and 403 responses | Workers Logs, `$workers.event.response.status` | a jump: a sign-in or scope change broke connections |
| Exceptions and CPU time | Workers Logs, outcome `exception`, CPU limit | any exception; CPU time well above the previous version |
| Slow calls | the audit log's `duration_ms` by tool; the traces (`OBSERVABILITY.md`) | a tool clearly slower than before, or a Neon query in the trace that wasn't there |
| Queue backlog and dead letters | queue consumer logs; the three `-dlq` queues | any message in a dead-letter queue |
| Workflow runs | the sales-report Workflow's runs | a run stuck or errored |
| Confirmations | the audit log's `input_required` and `confirmation_needed` results | a tool that should ask first and didn't, or asks and never completes |
| Tenant mix-ups | the audit log: each line's `org_id` and `user_id` against the token's | any line where they differ: stop, roll back, treat as an incident |
| Sign-ins | D1 `oauthAccessToken`, the last hour | no new tokens at all while clients are in use |

## 8. Changes to the plan

Approved on 2026-12-27 and written in `plan.md`, section 7: from the second release on, production is a gradual rollout (section 5) with versions tagged `v<version>`. The first release stays one full deploy from my machine.
