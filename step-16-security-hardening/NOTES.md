# Step 16 notes: Security hardening

**Live server:** not deployed yet.

**Project defence:** not needed for this step (the next milestone is step 18).

Like steps 12 to 15, this step runs in the second Cloudflare account and the
`learn-mcp-2` Neon project, because the first ones are full and their servers
stay live for grading.

## Setting up (prompt 1)

Copied from `step-15-events` (code and config only, not its README, notes,
screenshots or local secret files), with every `step-15` name changed to
`step-16`, and `compatibilityDate` set to 2026-12-20.

Step 16's own resources, none shared with an earlier step:

| Resource | Name |
| --- | --- |
| Worker | `learn-mcp-step-16` |
| D1 (sign-in data only) | `learn-mcp-step-16-auth`, sign-in migrations applied |
| KV (settings cache) | `learn-mcp-step-16-cache` |
| Queues | `learn-mcp-step-16-order-imports` and `-dlq`, `learn-mcp-step-16-events` and `-dlq` |
| Workflow | `learn-mcp-step-16-sales-report` (made on the first deploy) |
| Neon, shared database | branch `step-16` of `learn-mcp-2`, from `step-15` |
| Neon, retail company | branch `step-16` of `stockroom-tenant-retail`, from `step-15` |
| Hyperdrive | `learn-mcp-step-16` and `learn-mcp-step-16-retail` |

The owner connection strings are in the git-ignored `.env.step-16`, and the
local auth secret in the git-ignored `.dev.vars`.

Checks after the copy: `npm ci`, the typecheck, and the full suite (42 files,
869 tests). Five tests in three files failed on dropped Neon connections
("Connection terminated unexpectedly", "proxy request failed"); those three
files passed on a rerun (249 of 249).

## Threat model (prompt 2)

`SECURITY.md` lists the assets, the attackers, the entry points, what
already holds, and twelve risks ranked by likelihood and impact, each with
the prompt of this step that fixes it. No code changed. The top three:
indirect prompt injection that leads to a write, destructive tools with no
confirmation the server enforces, and tokens with no scopes.
