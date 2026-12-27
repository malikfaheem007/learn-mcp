# Release review: the rules

Every production release is reviewed against these rules before I approve the `deploy-production` job (`RELEASE.md`, section 4). Claude does the review and writes the findings below; I read them and decide. **Approved on 2026-12-27.**

## Severity

| Severity | Means | Production |
|---|---|---|
| **Blocking** | It could show one company's data to another, expose a secret, let someone do what their role doesn't allow, give a wrong business answer, break an `ARCHITECTURE.md` rule, or ship a commit that the gate didn't check | **No deploy** until it is fixed and the affected checks have run again |
| **Important** | Wrong or misleading for a user, or a weakness that isn't a leak (a misleading tool description, a stale result, a missing test for a rule) | Fixed before release, or accepted by me in writing here with a date and the release that will fix it |
| **Minor** | Wording, notes, tidiness, nothing a user would notice | Fixed when convenient |

When in doubt between two severities, the higher one.

## What the review covers

The range is every commit since the last production release (for 1.0.0: everything step 18 changed since it copied step 17 in `d90837d`).

### 1. It does what the approved plan says, and nothing outside it

- Each change matches `plan.md` (or a revision I approved, written there first). For 1.0.0 that includes section 9: no tool, schema, widget, skill or tenant rule changes.
- Compare the server with the previous release: `src/`, `widgets/`, `skills/`, `migrations/`, `db/` and `cloudflare.config.ts`. Every difference must be explained by the plan or the changelog.
- No resource of an earlier step is used, and no staging resource is named in production's config (or the reverse).
- Blocking: a change nobody approved. Important: an approved change missing from `CHANGELOG.md`.

### 2. Tenant isolation, permissions and secrets

- The cross-tenant and cross-user suites pass in CI for this exact commit.
- The company and user still come only from the token (`src/tenant.ts`); membership and role are still checked on every request; background work still carries and re-checks the tenant envelope.
- Each admin tool still requires `stockroom:admin` (`src/scopes.ts`), and each destructive or costly tool still confirms (`src/confirm.ts`), with `requestState` bound to company, user, tool and arguments.
- No secret, connection string or token in the diff, a log line, a test fixture, a screenshot or `NOTES.md`; staging and production have different secret values (`plan.md`, section 5); the GitHub token can only deploy Workers on the third account.
- Blocking: any of these broken.

### 3. The rules in `ARCHITECTURE.md`

- `bash scripts/check-architecture.sh` passes.
- Read the diff for what the script can't see: a transaction or tenant set outside `src/db.ts`, a key or object name built by hand, a secret read in a new place, an import in the wrong direction, an ID taken from tool input.
- A rule and the code it governs did not change in the same commit.
- Blocking: a rule broken. Important: a rule changed without a reason written beside it.

### 4. Tool schemas, descriptions and annotations

- Every input and output schema is a Zod `z.object(...)` with tight limits (required fields, enums, lengths).
- `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` match what each tool really does.
- Descriptions and result text are true for the data the tool can return, written for the model, and don't invite a call nobody asked for.
- A changed description means the manual tool-choice pass runs again (`scripts/release-gate.ts` enforces it).
- The tool-choice results of the latest pass are read for patterns: a tool chosen first that nobody asked for, or a change that wasn't made.
- Blocking: a wrong annotation on a tool that changes data, or a description that leads the model to a wrong business answer. Important: a misleading description or result text.

### 5. `VERIFICATION.md` matches the commit being released

- Its heading names this commit and the staging version that was tested, and the staging deploy's version message names the same commit.
- All four levels ran on that version: the oracle comparison and the browser check on staging, not on an older deploy.
- Failures are written down with what changed, and "What this does not prove" is honest about this release.
- Blocking: any level missing, or run on another commit or version.

## Writing a finding

```markdown
| # | Severity | Area | Finding | Where | Decision |
|---|---|---|---|---|---|
| 1 | important | 4 | compare_designs says the totals are the same in both designs, but staging's frozen snapshot differs by 14,525 | src/compare-designs.ts:112 | fix before release |
```

## Reviews

### Release 1.0.0 (first production release), reviewed 2026-12-27

- **Range:** `d90837d` (step 18 copied step 17) to `6420ea1`, plus `b800cd7` (finding 1's fix, the release checklist and the rollout script).
- **Tested on:** staging version `de503942`, built from `b9d9cc1`. No server file (`src/`, `widgets/`, `skills/`, `migrations/`, `db/`, `cloudflare.config.ts`, `environments.ts`, `package.json`) changed between `b9d9cc1` and `6420ea1`; finding 1's fix is the first.

| # | Severity | Area | Finding | Where | Decision |
|---|---|---|---|---|---|
| 1 | important | 4, 1 | compare_designs told the model "The total is the same in both designs", but `staging.flat_sales` is a frozen copy, so once orders are added the totals differ (14,525 on staging in claude.ai and Desktop; ChatGPT noticed it too). The fix replaces the sentence with where a different total comes from, and a unit test keeps it out. It changes a tool's result text, which plan section 9 rules out, so it is a change to the plan | `src/compare-designs.ts:112`, `:134`; `test/unit/compare-designs.test.ts` | Fixed in `b800cd7`; **approved by me as a plan change on 2026-12-27**. The file holds no tool registration or description, so the manual pass still counts |
| 2 | important | 4 | Asked to change something, both clients often read the current state first: `get_company_settings` before updating the target (tc-09) or the large-sale threshold (tc-28), `view_draft` before adding (tc-16), `list_orders`/`get_sales_summary` before creating an order (tc-20). In claude.ai the change was then never made in tc-20 and tc-28. Same on the retries | `evals/manual-pass.md`; the descriptions of `update_company_playbook`, `update_company_settings`, `add_to_draft`, `create_order` | **Accepted by me for 1.0.0 on 2026-12-27; fix in 1.1.0.** Both clients are at or above their baseline (claude.ai 26 vs 22, ChatGPT 29 vs 29), and a description change means the 30 requests again in both clients |
| 3 | important | 4 | A sales report waiting for approval keeps the figures from when it was built. Asking again for the same period returns that report (one unfinished report per person and period), and `approve_report` publishes it without saying orders were added since | `db/migrations/0014`; `start_sales_report`, `generate_sales_report`, `approve_report` | **Accepted by me for 1.0.0 on 2026-12-27; fix in 1.1.0** (the approval should show when the figures were taken and how many orders came after). Production starts with only the seed data |
| 4 | minor | 4 | ChatGPT called `start_sales_report` again after reading a report's status (tc-25, tc-26); the server returned the same unfinished report, so nothing was duplicated | Workers Logs, 27 December 12:15 to 12:16 | Accepted by me (2026-12-27); look at it with finding 3 |
| 5 | minor | 2 | ChatGPT can't step up to `stockroom:admin`, so the 8 admin tools are refused there (403) while claude.ai and Claude Desktop can use them. A client limitation; the server is right to refuse | `TEST-PLAN.md`, "ChatGPT can't step up" | Accepted by me (2026-12-27): admins use Claude for admin work; noted for the client |
| 6 | **blocking** | 5 | `VERIFICATION.md` doesn't exist in step 18 yet: the oracle comparison and the browser check haven't run on staging | `RELEASE.md`, section 3, checks 6 to 8 | **Resolved on 2026-12-27.** Both ran on staging version `bf153d48` (built from `b800cd7`, after the fix): oracle 13 of 13, browser 3 of 3. `VERIFICATION.md` written for `b800cd7` |
| 7 | **blocking** | 2 | The isolation suites haven't run in CI for this release: the last CI run is for `b9d9cc1` (24 December), and the push of `6420ea1` started no run yet | CI `tenant-isolation` | Open: wait for the run of the release commit. On 2026-12-27 GitHub refused to start any run: "Actions has been disabled for this repository". I enabled Actions on the fork, and run 52078348084 started on `b800cd7`. **Resolved on 2026-12-27:** `checks`, `build`, `deploy-staging`, `tenant-isolation` (123 of 123) and `release-gate` passed; `deploy-production` waits and was not approved, because the first release is deployed from my machine |
| 8 | **blocking** | 1 | Production isn't set up: its migrations, connector password, test users and seed data (plan section 6) and its secrets | `RELEASE.md`, section 3, check 10 | Open, in progress on 2026-12-27: migrations confirmed (D1 and both Neon databases, nothing new to apply); first deploy from my machine as version `65a2be56` (commit `4b4399f`, source the same as `b800cd7`) with production's own two secrets; `npm run smoke:production` passed. **Resolved on 2026-12-27:** test users A and B signed up in production (B verified with `user:verify-email:production`); company A seeded (60 orders, 131 lines, the same lines as the oracle file) and its policies embedded (credit terms, discounts, returns); the test plan run on `65a2be56` in claude.ai (sections 1 to 6) and ChatGPT (1 to 5), `test-runs/production-2026-12-27.md`. No server fault; what failed was the clients and the browser, as noted there |
| 9 | important | 1 | Found by the practice rollback on staging: `scripts/rollout.ts rollback` failed with "Invalid JSON in --versions". The script ran cf through `npx` and `cmd.exe` on Windows and passed the split as `--versions @file`, which cf 1.1.0 refused even in a dry run, while inline JSON worked. A broken rollback would have cost time in a real incident. The fix runs cf straight through node with no shell (every argument arrives as written) and passes the JSON inline. Release tooling only: plan section 9 rules out changes to tools, schemas, widgets, skills and tenant rules, and none changed | `scripts/rollout.ts` | **Fixed on 2026-12-27.** Typecheck and architecture check passed. Then the practice rollback ran: staging to `de503942`, smoke passed, back to `bf153d48`, smoke passed (`NOTES.md`) |

**Checked and fine**

- Area 1: the server differs from step 17 only in the Worker name and the queue consumers choosing by the name's ending (`src/queues.ts`), both in plan section 4. Staging and production use six different resource IDs in `environments.ts`, and no earlier step's name appears in `cloudflare.config.ts` or `environments.ts`. The CI and `scripts/rollout.ts` changes are the plan revision approved today.
- Area 2: no connection string, Neon password, API key, token or secret value in any step 18 commit since `d90837d` (searched by pattern); `.dev.vars`, the three `.env.step-18*` files and `hyperdrive.json` are git-ignored. Tenant, scope and confirmation code is unchanged since step 17. That staging and production hold different secret values is from how they were made (prompt 3, `--secrets-file`), not read back.
- Area 3: "Architecture check passed: 6 rules". No rule changed in step 18.
- Area 4: no schema or annotation changed since step 17.
