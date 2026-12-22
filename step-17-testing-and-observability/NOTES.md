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
