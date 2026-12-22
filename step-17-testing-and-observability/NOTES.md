# Step 17 notes: Testing and observability

**Live server:** not deployed yet.

**Project defence:** not needed for this step (the next milestone is step 18).

From this step on, the server runs in a **third Cloudflare account**
(`learn-mcp-3`). The second account, which holds steps 12 to 16, is at the
Workers Free limit of 10 Hyperdrive configs (two for each step), and those
steps stay live until they are graded. The retail company also has a **new
Neon project**, `stockroom-tenant-retail-2`: the first one reached Neon's free
limit of 10 branches at step 16, and its branches form a chain (each step's
branch is the parent of the next), so none can be deleted while the later
ones need it.

## Setting up (prompt 1)

Copied from `step-16-security-hardening` (code and config only, not its
README, notes, screenshots or local secret files), with every `step-16` name
changed to `step-17`, the account set to `learn-mcp-3`, and
`compatibilityDate` set to 2026-12-22. Migrations were copied unchanged.

Step 17's own resources, none shared with an earlier step:

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-17` |
| D1 (sign-in data only) | `learn-mcp-step-17-auth`, sign-in migrations applied |
| KV (settings cache) | `learn-mcp-step-17-cache` |
| Queues | `learn-mcp-step-17-order-imports`, `-events`, `-audit`, each with a `-dlq` |
| Workflow | `learn-mcp-step-17-sales-report` (made on the first deploy) |
| Neon, shared database | branch `step-17` of `learn-mcp-2`, from `step-16` (migrations 0001 to 0016 already there) |
| Neon, retail company | branch `step-17` of the new project `stockroom-tenant-retail-2`, from its empty `production`; migrations 0001 to 0016 applied |
| Hyperdrive | `learn-mcp-step-17` and `learn-mcp-step-17-retail`, caching off, as `stockroom_connector` with a new password on each database |

The owner and connector connection strings are in the git-ignored
`.env.step-17`, and the local secrets (`BETTER_AUTH_SECRET`,
`CONFIRMATION_HMAC_KEY`, both newly generated) in the git-ignored `.dev.vars`.

Checks after the copy: `npm ci` and the typecheck passed. The full suite (50 files, 998 tests, about 88 minutes) had 6 failures on the first run. Five were network errors reaching Neon ("temporarily_unavailable", "proxy request failed", "Connection terminated unexpectedly"). The sixth, in `test/audit.test.ts`, is a flaky test: two audit lines made in the same millisecond, read back with `ORDER BY at`, can come back in either order. A rerun of the five files failed 6 different tests, all on network errors, and a third run of the two files still failing passed (143 of 143). So every test has passed at least once against the step 17 resources.

To fix in prompt 3: make the audit test independent of the order of lines with the same time.

## Test plan (prompt 2)

What the server has to test: 24 tools, 4 widgets (`ui://`), the skills (`skill://`), no prompts (`prompts/list` must stay empty), two Durable Objects (`UserState`, `CompanyEvents`), three queue consumers with their dead-letter queues (order imports, events, audit), one Workflow (`SalesReportWorkflow`) behind the report Task, events (poll, subscribe, webhooks, outbox), and auth (OAuth, scopes, sign-in pages). Before this step, 48 of the 50 test files needed a Neon branch, so there was no fast suite.

| Kind | Where it runs | What it catches that the others don't |
|---|---|---|
| Unit (`test/unit/`, new) | Workers runtime, no Neon or network, seconds; in CI on every push | A wrong rule or sum, pointed to the exact function: the webhook SSRF guard, signatures, CSV parsing, sealed confirmations, report totals, schema limits. Never fails on the network |
| Integration over MCP | Workers runtime with this run's Neon branch, real tokens on `/mcp`; on my machine before each deploy | The pieces together: OAuth, scopes, row-level security, the tenant router, the real queue, Workflow and Durable Object paths, and that no company or user sees another's data |
| Evals (prompt 4) | The Claude API with my staging server | Whether the model picks the right tool and arguments. Tests name the tool themselves, so they can't catch overlapping tools or weak descriptions |
| Manual pass (prompt 4) | claude.ai, Claude Desktop, ChatGPT | Whether widgets and confirmations really show in each client |

Gaps found, to fill in prompt 3: a unit suite (`npm run test:unit`) with no Neon; a cross-user suite (two users in one company: drafts, rate limits, unpublished reports, confirmation tokens); the flaky audit test; one retry for Neon network errors in the integration run.

My decision: CI runs only the unit suite (and later the architecture check), so GitHub holds no secrets. The full suite runs on my machine before deploying.
