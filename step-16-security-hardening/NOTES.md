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

## Confirmations for destructive tools (prompt 4)

Before a destructive or irreversible tool acts, the user confirms it
themselves, and the server checks that they did (`src/confirm.ts`). Each tool
first runs its own checks (role, input, the target exists), so nobody is
asked to confirm something that would fail anyway.

| Tool | When it asks | What the user types |
| --- | --- | --- |
| `remove_member` | always | the member's email |
| `clear_draft` | when the draft has something in it | `CLEAR` |
| `add_policy_document` | when it replaces an existing document | the document_id |
| `bulk_import_orders` | always | the number of orders in the file |
| `approve_report` | when the report is ready to publish | `PUBLISH` |
| `invite_member` | only with role admin | the email |

There is no "cancel order" tool in this server. `remove_member`'s old
`confirm: true` argument is gone: the model could set it by itself.

**With forms (elicitation).** The tool returns `input_required` with a form
that says exactly what will happen ("Remove Sara Khan <sara@...> (member)
from your company. ... To confirm, type sara@... below.") and one text
field. Never a password, token or payment detail. The client sends the
answer back with the `requestState`, and only then does the tool act. A
decline or cancel changes nothing.

**Without forms (fallback).** A client that doesn't declare form
elicitation (including every 2025-era client) gets two calls: the first
only describes the action and returns a confirmation token; the second must
send the same arguments plus `confirmation: <token>`.

**What our bind function puts in.** The SDK's `createRequestStateCodec`
signs the state with `CONFIRMATION_HMAC_KEY` (a Worker secret of 32 bytes,
separate from `BETTER_AUTH_SECRET`), checks the 5-minute expiry and compares
in constant time. It binds the state only to what `bindingOf` returns,
which is exactly these six values joined by NUL bytes:

1. `stockroom-confirm-v1` (a label, so this HMAC means nothing elsewhere)
2. the MCP method, `tools/call`
3. the company (`orgId`) from the verified token
4. the user (`userId`) from the verified token
5. the tool's name
6. a SHA-256 of the tool's arguments in a fixed key order, without `confirmation`

The codec doesn't see tool arguments itself, so the `/mcp` route reads the
tool name and argument digest from the JSON-RPC body and puts them in
`authInfo.extra` beside the tenant (`withToolCall`). The state is signed, not
encrypted: its payload holds only the mode (`elicit` or `token`), the tool,
the word to type and a random nonce. The binding is stored only as an HMAC
tag, so no company or user ID is readable in it.

**What is refused**, and nothing changes:

- an answer with no state (missing);
- a state for other arguments or another tool (changed): `-32602`;
- a tampered or garbage state: `-32602`;
- an expired state: `-32602`;
- another user's state, in the same company or another one: `-32602`;
- a wrong word typed;
- a confirmation used a second time (the user's Durable Object remembers
  each nonce until it would have expired);
- a form's state sent as a fallback token (that would skip typing the word).

The fallback token gets the same checks, with a tool error that says why.

**Tests.** `test/confirm.test.ts` (21 tests), and two in
`test/tenancy/cross-tenant.test.ts` (A's state and A's token replayed by
company B). Tests that are about something else now confirm the way a model
does once the user agrees (`callConfirmed` in `test/helpers.ts`).

Test results (20 December 2026): `test/confirm.test.ts` 21 of 21. The 17
files this change touches ran together: 531 of 536. Two failures were real
and are fixed: the UserState table list now includes `used_confirmations`,
and the data matrices now start each tool with an empty rate-limit count,
because a confirmed tool makes two write calls and company A ran into the
limit of 20 a minute (the limit itself is still tested in
`test/rate-limit.test.ts`). The other failures were a dropped Neon
connection ("couldn't answer just now", "can't reach your company's data",
30-second timeouts). On reruns `test/user-state.test.ts` and
`test/data-matrix.test.ts` passed. `test/tenancy/cross-tenant.test.ts` had
5 and then 9 network failures, each in a different test, and every one of
those tests passed in another run. The two new replay tests passed every
time. The full suite runs again before the deploy (prompt 7).
