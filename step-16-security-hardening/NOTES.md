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

## Tokens and scopes (prompt 3)

**What every token must pass** (`requireMcpAuth` in `src/index.ts`): our
signature, the issuer `<url>/api/auth`, the audience exactly `<url>/mcp`,
and the expiry. Otherwise 401, with a `WWW-Authenticate` header that names
the sign-in metadata and the scopes to ask for. The token is never sent on:
Neon, Workers AI and webhooks use their own credentials.

**Four scopes** (`src/scopes.ts`):

| Scope | Lets the app | Tools |
| --- | --- | --- |
| `stockroom:read` | read the company's data (every request needs it) | the 14 read-only tools, widgets, skills, `events/poll`, `tasks/get` |
| `stockroom:write` | record orders, drafts, reports | `create_order`, the draft tools, `start_sales_report`, `generate_sales_report`, `tasks/update`, `tasks/cancel` |
| `stockroom:events` | send events to a web address | `events/subscribe`, `events/unsubscribe` |
| `stockroom:admin` | run the company | members, settings, playbook, policy documents, bulk import, `approve_report` |

A client first asks for read, write and events (plus `offline_access`).
Admin isn't asked for up front: an admin tool answers 403
`insufficient_scope`, `scope="stockroom:admin"`, and the client can sign in
again for it (step-up).

**What `requireScopes` checks, and what it leaves to us.** It is a check
the MCP SDK's HTTP transport runs before a `tools/call` reaches the tool:
does the token's `scope` list include the tool's scope? If not, the request
ends with 403 `insufficient_scope` and the tool never runs. It knows nothing
about people. It doesn't know who is an admin, which company the token is
for, or whether the user was removed a minute ago. That is still our check:
the company comes from the token's `org_id`, and the membership and role
are read from the database on every request (`src/tenant.ts`), then
`requireAdmin` inside each admin tool. So an admin tool needs both: the
`stockroom:admin` scope (the user let this app run the company) and the
admin role (the person is an admin). It also only covers tools (and
`resources/read`, `prompts/get`): `events/subscribe` and `tasks/cancel` are
checked in the `/mcp` route, from the JSON-RPC body.

Tests: `test/scopes.test.ts` (17 tests). The full suite (43 files, 887 tests)
ran once; ten files stopped on a dropped Neon connection ("proxy request
failed", "Connection terminated unexpectedly") and all ten passed on a rerun
(331 of 331).
