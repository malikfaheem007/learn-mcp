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

Step 18's review of release 1.0.0 stays in `step-18-deploy-and-test/REVIEW.md`, and step 19's release 1.1.0 in `step-19-generative-ui-dashboard`. The reviews of step 20's releases go here.
