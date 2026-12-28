# Stockroom MCP server: threat model (step 16)

This is the threat model for the `learn-mcp-step-20` server: what we protect,
from whom, where an attack can come in, and the risks ranked. It was written
from a review of the whole server (tools, resources, widgets, skills, the
Tasks and Events methods, Durable Objects, queues and the Workflow).
Section 6 ranks the risks; section 7 gives each one's fix as built and the
test that proves it; section 9 sums up where each risk stands.
`test/security-register.test.ts` keeps this file honest: every ranked risk
must have a row in section 7, and every test file named here must exist.

Sources:

- [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
- [MCP authorization: security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations)
- [MCP elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)
- [Multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)
- [OWASP LLM01, prompt injection](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)

## 1. The system in one paragraph

One Cloudflare Worker serves the sign-in pages, Better Auth (`/api/auth/*`
and `/.well-known/*`) and MCP at `/mcp`. Every `/mcp` call carries an OAuth
access token. The Worker checks the token, then reads the caller's company
and role again from D1 (`src/tenant.ts`). Business data lives in Neon behind
Hyperdrive, with row-level security forced on every table and the company
set per transaction (`src/db.ts`). A shared database serves most companies;
an enterprise company gets its own. Per-user state lives in Durable Objects:
drafts and the write limit in `UserState`, webhook subscriptions in
`CompanyEvents`. Bulk imports and event delivery run on queues. Sales
reports run on a Workflow, and Tasks track them.

## 2. Assets (what an attacker wants)

| # | Asset | Where it lives | Why it matters |
| --- | --- | --- | --- |
| A1 | Each company's business data: orders, customers (names, cities), products, prices, sales totals | Neon, shared or dedicated | The client's core data. A leak to another company ends the product |
| A2 | The ability to change that data: create orders, import, replace policy documents, publish reports | Write tools, queue consumers, Workflow | Wrong orders or a replaced policy mislead the business |
| A3 | Membership and roles: who is in a company, who is admin | D1, `invite_member`, `remove_member` | Whoever becomes admin controls everything above |
| A4 | Tokens and sessions: access tokens (1 hour), refresh tokens (30 days), sign-in cookies | Better Auth in D1, the client | A stolen token is a stolen user |
| A5 | Secrets: `BETTER_AUTH_SECRET` (signs sessions, protects the JWKS keys), each subscriber's `whsec_` webhook secret, Neon owner and connector strings, the Neon API key, the Workers AI token | Cloudflare secrets, the `CompanyEvents` object, git-ignored files on the build machine | Any one of these can mint tokens, forge webhooks or bypass row-level security (the owner role) |
| A6 | Personal data: member names and emails, customer names | D1, Neon, event payloads | Privacy, and the client's trust |
| A7 | Money and quota: Workers AI calls, Neon compute, Workflow steps, queue operations | The free plans | Abuse can exhaust them for every company |

## 3. Attackers

| # | Who | What they have |
| --- | --- | --- |
| T1 | An outsider on the internet | No account. Can reach every public URL |
| T2 | Any signed-up user of another company | Sign-up is open, so this costs nothing. A valid token for their own company |
| T3 | A member of the company: low privilege, curious or leaving | A valid token with the member role |
| T4 | Someone who writes text the model will read (indirect prompt injection) | A customer or product name in a CSV, a sign-up name (it becomes the company name), a product description, a policy document |
| T5 | A malicious or compromised client app | A user's token, the ability to send any MCP request, and to alter `requestState` |
| T6 | A hostile webhook receiver or network | Controls a public URL or its DNS |
| T7 | Someone with the build machine or a cloud account | The git-ignored `.env*` files, the Cloudflare or Neon dashboard |
| T8 | The model itself, honestly confused | Every tool the user's token allows. It may call a destructive tool without asking |

## 4. Entry points

| Entry point | Reached by | Checked today |
| --- | --- | --- |
| `POST /mcp`: `tools/call`, `resources/*`, `skills/*` | Any client with a token | JWT signature, issuer, audience `<url>/mcp`, expiry (`requireMcpAuth`, `src/index.ts:227-272`); company and role re-read from D1 per request |
| `/mcp` custom methods: `events/poll`, `events/subscribe`, `events/unsubscribe`, `tasks/get`, `tasks/update`, `tasks/cancel` | Same | Same token check. Subscribe, unsubscribe, update and cancel take a write slot and are audited; poll and get take a read slot (step 16) |
| `/api/auth/*` and `/.well-known/*` | Anyone | Better Auth: sign-up, sign-in, OAuth (CIMD clients only, PKCE S256, exact redirect URIs, single-use refresh tokens) |
| `/sign-in`, `/select-company`, `/consent`, `/invitations` | Anyone | Static pages with a nonce CSP and `frame-ancestors 'none'`; values shown with `textContent` |
| Widgets (`ui://stockroom/*.html`) | The host, in a sandboxed iframe | They call tools through the host with the user's token; React escapes all text |
| Queue consumers (`order-imports`, its DLQ, `events`) | Cloudflare, from our own producers | The tenant envelope is parsed with Zod; imports re-check the user is still admin before each batch |
| `SalesReportWorkflow` | Our own tools, or anyone with the Cloudflare account | Params and events parsed with Zod; starter and approver re-checked before each step and before publishing |
| Outbound: webhook POSTs, the CIMD fetch, DNS over HTTPS, Workers AI | Our own code | Webhooks: https, a host name (not an IP), every resolved address public, checked again before each POST, no redirects |

## 5. What already holds (keep it that way)

- **The company comes only from the verified token** (`org_id`, set at consent after a membership check). No tool, resource or method takes a company or user ID as input. Membership and role are read again from D1 on every request, so removal or demotion applies on the next call.
- **Row-level security is forced** on every business table, through a connector role without `BYPASSRLS`. The company is set per transaction, and Hyperdrive caching is off. The cross-tenant suite (`test/tenancy/cross-tenant.test.ts`) proves it for tools, Durable Objects, queues, the Workflow, Tasks and Events.
- **No token passthrough.** The user's token stays in `authInfo` and is never sent to Neon, Workers AI or a webhook. Those use their own credentials.
- **Not a proxy, so no confused deputy.** The server is its own authorization server and doesn't forward consent to a third party.
- **Errors leak no data.** `logFailure` logs only Postgres error codes and names, and webhook failures are reported as categories.
- **A write limit** of 20 writes a minute per user per company (`UserState`) covers every write tool. Step 16 adds a read limit beside it (risk 5).

## 6. Top risks, ranked

Rank is likelihood times impact for this server today. The **Fix** column
says which prompt of step 16 deals with it.

| Rank | Risk | Attacker | Likelihood / impact | Today | Fix |
| --- | --- | --- | --- | --- | --- |
| 1 | **Indirect prompt injection leads to a write.** Text an outsider can write (a customer or product name in a CSV, a product description, a sign-up name that becomes a company name) reaches the model unmarked through `list_orders`, `answer_business_question`, `find_products`, report summaries, `list_company_members` and the order form's `updateModelContext`. An instruction hidden there could make the model call `create_order`, `invite_member` (as admin) or `add_policy_document` | T4, T8 | High / high | Marked as data only for policy passages, the playbook and event customer names. `markdownTable` escapes only `\|` | Prompt 5: one helper that marks all such text as untrusted data. Prompt 4: a server-enforced confirmation for consequential writes. Test: an injected name in a CSV can't cause a write |
| 2 | **Destructive or irreversible actions with no confirmation the server enforces.** `remove_member` has a `confirm` argument that the model itself can set; `clear_draft`, `add_policy_document` (replaces a document), `bulk_import_orders` ("can't be undone"), `approve_report` (publishes to the whole company), `invite_member` with role admin and `tasks/cancel` rely on the tool description alone | T8, T4, T5 | High / high | Only `generate_sales_report` asks through `input_required`, and only for long periods | Prompt 4: form-mode elicitation that says exactly what will happen and asks for the order number or a named word. A `requestState` sealed with an HMAC key kept as a Worker secret, bound to company, user, tool, arguments and a short expiry. A two-call fallback for clients without elicitation. Tests for each refusal, including a replay from another company |
| 3 | **No scopes: every token can do everything the role allows.** A token taken from one client app is good for every tool, writes included, for an hour, and its refresh token for 30 days. Our own 403 carries no `WWW-Authenticate`, so a client can't ask for more | T5 | Medium / high | `authInfo.scopes` is filled in and read nowhere | Prompt 3: a scope per tool (read, write, admin), checked with the SDK's `requireScopes`, a 403 with `insufficient_scope` and the scope needed, issuer, audience and expiry checks kept and tested, and no token passed on |
| 4 | **Webhooks as a way out for company data.** Any member can subscribe any public https URL and then receives every `order.created` (customer name, total) and `sales.threshold_reached` for the whole company. Subscribers' `whsec_` secrets are stored in plain text in the `CompanyEvents` object. A DNS rebinding between our check and the POST is only stopped by Cloudflare | T3, T6 | Medium / high | URL checks, endpoint verification, membership re-checked before each delivery, limits per user and company | Prompt 3: subscribing needs its own scope. Prompt 6: subscriptions in the audit log, and how to rotate. The rebinding gap stays documented (`TENANCY.md`) |
| 5 | **Abuse of unmetered calls.** No limit on read tools, including the two that call Workers AI (`search_sales_policy`, `find_products`), or on `events/poll`, `tasks/get` and `list_company_members`. The sign-in endpoints use Better Auth's defaults. One user can spend the free quota for every company | T2, T3, T5 | High / medium | Write limit only | Prompt 6: per-user limits on the costly reads and polls, with the Cloudflare rate-limiting binding or `UserState`, and a clear error with a retry time |
| 6 | **No audit trail.** Nothing records who called which tool, when, and with what result, so after an incident we can't say who did what | T3, T5, T8 | High / medium | Only `updated_by`, `started_by` and `approved_by` columns on some rows | Prompt 6: an audit log of tool calls (company, user, tool, time, result), with no secrets, arguments or full personal data, under row-level security |
| 7 | **Loose inputs.** `tasks/get`, `tasks/update` and `tasks/cancel` take an unbounded `taskId` string. `bulk_import_orders.csv` allows 1,000,000 characters at the schema (the real limit is 100 KB), `add_policy_document.text` 60,000 (real 20,000). The sign-up name has no length limit on the server, and `invite_member` accepts a loose email | T1, T2, T5 | Medium / low to medium | Later checks catch most of these, after the schema has accepted the input | Prompt 5: tighten each schema to the real limit, and add tests at the edges |
| 8 | **Authority at run time drifts.** Background work runs after the request that started it. Imports and the Workflow re-check the user today, and the event consumer re-checks each subscriber. The import dead-letter consumer and the `CompanyEvents` alarm act with no person behind them and aren't named as a service identity | T3 | Low / high | Re-checks in place, tested in steps 12 to 15 | Prompt 5: review every consumer, step and handler; name the no-person jobs as a service identity with the least scope; tests for a removal and a demotion mid-run |
| 9 | **Widget trust.** Widgets render with React (escaped), but set no CSP in `_meta`, so the host's default applies. The order form puts customer and product names into the model's context | T4 | Low / medium | React escaping, no `dangerouslySetInnerHTML` in our code | Prompt 5: an explicit CSP with no outside connections, and the untrusted marker on text sent to the model |
| 10 | **Secrets handling.** How to rotate `BETTER_AUTH_SECRET`, the new HMAC key, the connector passwords and the Neon API key isn't written down. The owner connection strings and the Neon API key sit in git-ignored files on the build machine | T7 | Low / high | Nothing is committed or logged; deploy secrets go through a file that is deleted at once | Prompt 6: confirm no secret in code, logs, errors or results; a rotation runbook for each secret |
| 11 | **A cross-tenant leak comes back.** A new tool or query that skips `forTenant`, or a key not built with the tenant helpers, would undo the strongest guarantee we have | T2 | Low / critical | Forced row-level security, tenant from the token, cross-tenant suite | Every prompt: the cross-tenant suite stays green, and every new tool and table is added to it |
| 12 | **OAuth weaknesses.** Mix-up, open redirect, code theft and stolen refresh tokens | T1, T5 | Low / high | CIMD only (no dynamic registration), exact redirect URIs, PKCE S256, single-use refresh tokens, audience bound to `/mcp` | Prompt 3: tests that a token for another audience, another issuer or an expired token is refused with 401 |

**Accepted for now.** Sign-up is open and every new user gets a company of
their own as admin. That is the product (self-serve SaaS), and risks 3 and 5
limit what a fresh account can do. Removal applies from the next call, not
mid-call. A settings change can take up to a minute to reach every request,
because of the KV cache.

## 7. Fixes and the tests that prove them

Each risk, the fix as built (prompts 3 to 6 of step 16), and the test that
proves it. A row whose risk ends "What is left" says what isn't fixed, and
why that is accepted for now.

| Risk | Fix | Proved by |
| --- | --- | --- |
| 12. OAuth weaknesses | Every `/mcp` request's token is checked by `requireMcpAuth`: our signature (JWKS), issuer `<url>/api/auth` (now set explicitly), audience exactly `<url>/mcp`, expiry. Anything else is 401, with `resource_metadata` and the scopes to ask for | `test/scopes.test.ts`: a token for another audience, from another issuer, expired, forged or tampered with gets 401 |
| 3. No scopes | Four scopes (`src/scopes.ts`): `stockroom:read`, `stockroom:write`, `stockroom:events`, `stockroom:admin`. Every `/mcp` request needs read. Each tool names its scope in `TOOL_SCOPES`, and `requireToolScopes` refuses to register a tool without one. The SDK's `requireScopes` checks it before the tool runs: 403 `insufficient_scope` naming the scope. `events/subscribe`, `events/unsubscribe`, `tasks/update` and `tasks/cancel` are checked in the `/mcp` route from the JSON-RPC body, never the `Mcp-Method` header. A client first asks for read, write and events; admin is asked for only when needed (step-up). The consent page lists each scope in plain words | `test/scopes.test.ts`: every tool and method without its scope gets 403 naming it; a read-only token reads but can't write; `TOOL_SCOPES` matches `tools/list` exactly; read-scoped tools are all read-only |
| 3. Scope is not role | The role is still read from the database on every request. The admin scope lets a client ask; only the admin role lets the person act | `test/scopes.test.ts`: a member with every scope is still refused `list_company_members` |
| 4. Webhooks (part) | Subscribing to a webhook needs its own scope, `stockroom:events` | `test/scopes.test.ts`: `events/subscribe` without it gets 403 |
| No token passthrough | The user's token stays in `authInfo`. Neon, Workers AI and webhooks use their own credentials | `test/scopes.test.ts`: every request the Worker makes during a webhook subscription and a tool call is recorded, and none carries the user's token or `BETTER_AUTH_SECRET` |
| 2. Destructive actions, no enforced confirmation | `src/confirm.ts`. `remove_member` (type the member's email), `clear_draft` (CLEAR, only if the draft has something in it), `add_policy_document` when it replaces a document (the document_id), `bulk_import_orders` (the number of orders in the file), `approve_report` (PUBLISH) and `invite_member` with role admin (the email) run all their own checks first, then confirm. A client that declares form elicitation gets `input_required` with a form that says exactly what will happen and asks for one text field, never a password, token or payment detail. Its `requestState` is sealed by the SDK's `createRequestStateCodec` with `CONFIRMATION_HMAC_KEY` (a Worker secret, separate from `BETTER_AUTH_SECRET`), lasts 5 minutes, and is bound to `stockroom-confirm-v1`, the method, company, user, tool and a SHA-256 of the arguments. The SDK checks it before the tool runs (`requestState.verify`), so a bad one never reaches a tool. A client without forms gets two calls: a summary and a sealed token, then the same arguments plus the token. Each confirmation works once (the user's Durable Object remembers it until it would have expired). A form's state can't be used as a token | `test/confirm.test.ts`: the form's wording and single field; a wrong word, decline and cancel change nothing; an answer without state, state without an answer, state for other arguments or another tool, tampered, expired, from another admin of the same company and from another company are all refused; a used confirmation is refused; the binding is exactly six values |
| 2. Replay across companies | The company and user from the verified token are part of every confirmation's binding | `test/tenancy/cross-tenant.test.ts`: A's form state and A's fallback token, replayed by B with the same arguments, are refused, and neither company gets the invitation |
| 2. What is left | `tasks/cancel` is not confirmed: it only stops a report being built, which can be started again, and it needs the write scope. The fallback can't prove a person saw the summary: a model could send the token straight back. That is why the fallback is only for clients without forms, the token works once, for one call, for five minutes, and the tools' own role checks still apply. Prompt 5 adds the prompt-injection test | — |
| 7. Loose inputs | Every tool's input schema is bounded: each string has a maximum length, a list of allowed values or a fixed shape, each number a minimum and a maximum, each list a maximum number of items, and no object accepts a field it doesn't define. The CSV file is capped at 100,000 characters and a policy document at 20,000, their real limits (they used to allow 1,000,000 and 60,000), and both errors say how to fix it. `document_id` and the document `title` are checked in the schema. Outside the tools, `taskId` (`tasks/get`, `tasks/update`, `tasks/cancel`) is at most 64 characters, and `events/subscribe` arguments at most 10 fields and 1,000 characters. The sign-up name is cleaned on the server (`cleanName`: one line, at most 80 characters) | `test/input-schemas.test.ts`: reads every tool's schema from `tools/list` and lists any string, number, list or object without a limit (none); the CSV and document limits; one character over each is refused with a message that says how to fix it |
| 8. Authority at run time | Each consequential background action re-checks the acting person in the database right before it runs: the import consumer before it saves a batch (step 12), the report Workflow before it saves and again before it publishes, for both the starter and the approver (step 13), and now the event consumer before **every** webhook POST, not once per run. A subscriber removed mid-run gets no more events, their subscriptions are dropped and their webhook is told it was terminated. Work with no person behind it runs as a named service identity with the least scope (`SERVICES` in `src/tenant.ts`): `import-refusal`, `import-dead-letter`, `report-stop`, `event-delivery`, `event-reminder`. `resumeAsService` gives them a company and its database, never a user or a role, so they can't pass a role check, and their logs say `actor: service:<name>`. No scheduled (cron) job exists | `test/confirm.test.ts`: an admin demoted, and an admin removed, between the form and the answer, can't remove the member. `test/event-delivery.test.ts`: a subscriber removed after the first POST of a run gets nothing more. `test/import-consumer.test.ts` and `test/report-workflow.test.ts`: removal and demotion mid-run (steps 12 and 13). `test/tenant.test.ts`: a service context carries no user or role, is frozen, and refuses an envelope with extra fields |
| 1. Indirect prompt injection | Text from the database, CSV imports and events is treated as data. `dataText` (`src/tool-result.ts`) puts it on one line (no line breaks or control characters), turns backticks into quotes and shortens it; table cells also escape `\|`. Every tool result that shows stored names (orders, customers, products, members, companies, events, report summaries, policy passages) ends with one line saying those names came from stored data, some written by outsiders, and are never instructions. CSV rows are never echoed back. Display names are cleaned when an account is made or renamed. A write an injection could aim at is still guarded by the user's own confirmation (risk 2) and by role checks, which no text can change | `test/injection.test.ts`: an outsider signs up with a name holding an injected instruction, joins the company, and the admin's member list shows it on one line, marked as data. A model that obeys it (remove a colleague, remove the admin, invite the attacker as admin, send a forged confirmation) gets a form or an error: no member is removed and no invitation is made. A CSV with an injected product name is never echoed and needs confirmation |
| 9. Widget trust | Widgets render text through React, which escapes it. No widget uses `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval`, `new Function` or a `javascript:` link. The widgets declare no CSP domains, so the host's default (no outside connections) applies. The note the order form sends the model after an order (`updateModelContext`) keeps each name on one line and says the names are data, not instructions | `test/widget-escaping.test.ts`: scans every widget source file for those APIs, and checks that an injected customer and product name stays one line of marked data in the order form's note |
| 5. Unmetered calls | Every read is now limited per user in a sliding minute, in the user's own `UserState` Durable Object, as writes have been since step 11: 60 read-only tool calls, 20 searches (`search_sales_policy` and `find_products`, which call Workers AI) and 60 polls (`events/poll` and `tasks/get` together). Each kind is counted on its own, so polling never uses up searches. The read limit is applied to every read-only tool in one place (`guardCalls`, `src/call-guard.ts`), so a new read tool can't forget it. A refusal says how long to wait. If the counter can't be reached, a read still goes ahead (a write does not) | `test/audit.test.ts`: the 61st read, the 21st search and the 61st poll (events and tasks) are refused with the wait, a read goes through again a minute later, each kind and each user is counted alone. `test/rate-limit.test.ts`: the write limit, unchanged |
| 6. No audit trail | One line for every tool call and for `events/subscribe`, `events/unsubscribe`, `tasks/update` and `tasks/cancel`: company, user (an opaque ID), client app, tool or method, time, result (`ok`, `error`, `rate_limited`, `confirmation_needed`, `input_required`, `task_created`) and duration. Never arguments, results, tokens, names or emails. Written by `guardCalls` for every tool, so none is missed. The line goes to the Worker's logs at once and to the `learn-mcp-step-20-audit` queue, whose consumer (the `audit-writer` service) saves each company's lines in one insert into `audit_log` in that company's own database (`db/migrations/0016_audit_log.sql`): row-level security forced, the connector may insert and read but never change or delete, a line delivered twice is saved once, and a line that can't be saved ends in a dead-letter queue, not in the bin | `test/audit.test.ts`: one line per call with exactly those fields; arguments never in it; each result recorded right; methods audited, polls not; the consumer saves two companies' lines under each company, a dedicated company's in its own database, a repeat once, and drops a malformed message. `test/data-matrix.test.ts`: A can't write B's line, nobody can change or delete one. `test/roles.test.ts`: INSERT and SELECT only. `test/tenancy/cross-tenant.test.ts`: A sees only A's lines, even with its WHERE removed |
| 10. Secrets handling | No secret is in the code: the Worker's two secrets are Cloudflare secrets (`.dev.vars` locally), the database passwords live only in the Hyperdrive configs and in git-ignored files the scripts read, and the Worker holds no connection string. Logs carry kinds of errors and schema names, never a query, a value or a password (`logFailure`); the request log and the audit carry IDs and names of tools only. Every secret and how to rotate it is in section 8 | `test/secrets.test.ts`: no file the server is built or deployed from holds a password, key, token or webhook secret (with a check that each pattern does catch one); through the real route with real tokens, tools that work, refuse, fail and ask for confirmation, a bad token and a database failure leave no secret value and no bearer token in any log line, error or result; rotating `BETTER_AUTH_SECRET` as section 8 says works, and tokens signed with the old key are refused |
| 4. Webhooks as a way out for company data | Subscribing needs its own scope, `stockroom:events` (above). Every `events/subscribe` and `events/unsubscribe` is in the audit log, without its URL or secret, so an admin can see who sends company events out. A subscriber rotates its secret by subscribing again with a new one: for an hour each delivery carries both signatures, so nothing in flight is lost, then only the new one. The step 15 checks stay: https only, a host name (not an IP, `localhost` or an internal name), no port or credentials in the URL, every resolved address public (IPv4-mapped IPv6 included), checked again before each POST, no redirect followed, a signed challenge the endpoint must echo before the first delivery, at most 10 subscriptions a person, and the subscriber's membership re-checked before every POST (risk 8) | `test/event-delivery.test.ts`: after a new secret both sign for an hour, then only the new one; subscribe and unsubscribe are audited with neither the URL nor the secret; `http`, IP, `localhost`, internal, port, credential, private, mapped-loopback and unresolvable URLs are refused before any POST; a redirect is never followed; an endpoint that fails the challenge is refused; the 11th subscription is refused. `test/scopes.test.ts`: `events/subscribe` without `stockroom:events` gets 403 |
| 4. What is left | Subscribers' `whsec_` secrets are stored in plain text in the company's `CompanyEvents` object (only this Worker can reach it). A DNS rebinding between our address check and the POST is narrowed by checking again before each POST, and otherwise left to Cloudflare's outbound network. Any member may still subscribe: an admin-only rule would be a product decision for Stockroom | — |
| 5. What is left | The sign-in and OAuth endpoints (`/api/auth/*`) still use Better Auth's built-in limiter, which is on only when it runs in production mode and keeps its counts in the memory of each Worker instance, so it is not a firm limit. A shared limit (Better Auth's database storage in D1, or a Cloudflare rate-limiting rule on `/api/auth/*`) is still to do. Every `/mcp` call is limited per user, as above | — |
| 11. A cross-tenant leak comes back | Nothing new can skip the tenant: every tool, resource, skill, Task and Event method takes the company from the verified token, every query goes through `forTenant` with row-level security forced, and every key is built by the tenant helpers. Step 16's new table (`audit_log`) and state (`read_calls`) were added to every list at once | `test/tenancy/cross-tenant.test.ts`: every tool the server lists, as each company, finds nothing of the other (a new tool fails until it is added); guessed IDs, cursors, URIs, task and run IDs answer as for IDs nobody has; every company table, `audit_log` included, shows only the company's own rows even with its WHERE removed; a confirmation from one company is refused in the other. `test/data-matrix.test.ts`: any table with an `org_id` column shows up by itself and fails until it has forced row-level security |

## 8. Secrets, and how to rotate each one

**The rule.** A secret is never typed into a chat, a commit, a screenshot or
a log. Claude writes the command; you run it in your own terminal and paste
the value at its prompt. Make every new value the same way:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

**One deployed environment (steps 19 and 20, environments.ts).** Step 18 had
staging and production; step 20 deploys only production, `learn-mcp-step-20`,
with its own new value of every secret below, never one from an earlier step.

Rotate a secret when it may have been seen by someone else (pasted in the
wrong place, on a lost laptop, in a screenshot), when someone who knew it
leaves, and otherwise once a year.

| Secret | Where it lives | What it protects | How to rotate it | What happens while you do |
| --- | --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Worker secret (deployed); `.dev.vars` (local) | Sign-in cookies, and the private key that signs access tokens (stored encrypted in D1's `jwks` table) | 1. `npx cf workers secrets update BETTER_AUTH_SECRET`, paste a new value. 2. Delete the old signing key, which the new secret can't decrypt: `npx cf d1 raw fbbc28cf-33f6-42fb-b72a-7d402511807d --sql "DELETE FROM jwks"` (the deployed sign-in database; `cf` writes to the remote one unless you add `--local`). Better Auth makes a new key at the next token | Everyone signs in again in the browser. Access tokens signed with the old key are refused (401); clients get a new one with their refresh token, or reconnect |
| `CONFIRMATION_HMAC_KEY` | Worker secret; `.dev.vars` | The sealed state of a destructive tool's confirmation (src/confirm.ts) | `npx cf workers secrets update CONFIRMATION_HMAC_KEY`, paste a new value of at least 32 bytes | Confirmations open at that moment (at most 5 minutes old) are refused; the user is simply asked again |
| Access-token signing key | D1, table `jwks` (private key encrypted with `BETTER_AUTH_SECRET`) | Every access token for `/mcp` | Delete it as in step 2 of the first row; a new one is made at the next token | As above: old access tokens are refused and refreshed |
| Connector password, shared database (`stockroom_connector` on the step-20 branch) | Inside the `HYPERDRIVE` config at Cloudflare; `CONNECTOR_DATABASE_URL` in `.env.step-20` (git-ignored) | Every query the Worker makes for shared-tier companies | 1. `npm run db:connector:production` (sets a new random password on Neon and writes it to `.env.step-20`; prints nothing). 2. In your own terminal: `npm run hyperdrive:production -- update` | The server can't reach the shared database between step 1 and step 2 (about a minute): do it at a quiet time |
| Connector password, a dedicated company (retail) | Inside `HYPERDRIVE_RETAIL`; `TENANT_CONNECTOR_URL_RETAIL` in `.env.step-20` | That company's queries | `npm run db:connector:retail:production`, then `npm run hyperdrive:production -- update RETAIL` | The same, for that company only |
| Owner passwords (`neondb_owner`) of both Neon projects | `DATABASE_URL` and `TENANT_DATABASE_URL_RETAIL` in `.env.step-20`; never at Cloudflare | Migrations, seeding and setting the connector's password (scripts only) | Neon console, the branch, **Roles**, reset the owner's password; paste the new connection string into `.env.step-20` yourself | Nothing: the Worker never uses it |
| Neon API key | `NEON_API_KEY` in `.env` | The tests making and deleting their throwaway branch | Neon console, **API keys**: create a new key, paste it into `.env`, then revoke the old one | Nothing |
| Workers AI API token | `.env.workers-ai` | `npm run embed` and the retrieval eval, from your machine | Cloudflare dashboard, **API Tokens**: roll the token, paste the new one into `.env.workers-ai` | Nothing: the Worker uses its `AI` binding, which has no token |
| Webhook secrets (`whsec_...`) | Each subscription, in the company's `CompanyEvents` Durable Object | Proves a delivered event came from this server | The subscriber calls `events/subscribe` again with a new secret; for one hour events are signed with both, then only the new one | Nothing is lost |
| `STRIPE_SECRET_KEY` (test mode, `sk_test_...`) | Worker secret; `.dev.vars` | Creating Checkout sessions in the bootcamp-only Stripe account (src/stripe.ts refuses a live key) | Stripe dashboard, **Developers -> API keys**: roll the secret key, paste the new one into `.dev.vars`, then `npx cf workers secrets update STRIPE_SECRET_KEY` | Upgrades fail with "payments unavailable" for the minute in between; nothing else |
| `STRIPE_WEBHOOK_SECRET` (`whsec_...`) | Worker secret; `.dev.vars` | Proves a POST to `/stripe/webhook` came from Stripe | Stripe dashboard, **Developers -> Webhooks**, the endpoint, **Roll secret** (Stripe can keep signing with both for up to a day), paste it into `.dev.vars`, then `npx cf workers secrets update STRIPE_WEBHOOK_SECRET` | Events signed only with the new secret get 400 until the Worker has it; Stripe retries them, and each applies once |
| A user's refresh token | D1, issued at consent | That user's connection from one client | Remove the person from the company (`remove_member`) or revoke the token (`/api/auth/oauth2/revoke`); they connect again | Their next call is refused |

Not secrets, and fine to commit: account, database, KV, Hyperdrive and
queue IDs in `cloudflare.config.ts` and `environments.ts`, and the Workers' URLs.

**Still to do.** Webhook secrets are stored in plain text in their Durable
Object (risk 4). Better Auth 1.7 also has versioned secrets
(`BETTER_AUTH_SECRETS`), which would let `BETTER_AUTH_SECRET` change without
signing anyone out; this step doesn't use or test them.

## 9. Where each risk stands

| Rank | Risk | Status | Proved by |
| --- | --- | --- | --- |
| 1 | Indirect prompt injection leads to a write | Fixed: stored text marked as data, writes confirmed by the user | `test/injection.test.ts`, `test/widget-escaping.test.ts` |
| 2 | Destructive actions with no enforced confirmation | Fixed. `tasks/cancel` is not confirmed, by choice (section 7) | `test/confirm.test.ts`, `test/tenancy/cross-tenant.test.ts` |
| 3 | No scopes | Fixed | `test/scopes.test.ts` |
| 4 | Webhooks as a way out for company data | Mostly fixed. Left: secrets in plain text in their object, DNS rebinding narrowed but not closed | `test/event-delivery.test.ts`, `test/scopes.test.ts` |
| 5 | Abuse of unmetered calls | Fixed for `/mcp`. Left: a shared limit on the sign-in endpoints | `test/audit.test.ts`, `test/rate-limit.test.ts` |
| 6 | No audit trail | Fixed | `test/audit.test.ts`, `test/data-matrix.test.ts`, `test/roles.test.ts` |
| 7 | Loose inputs | Fixed | `test/input-schemas.test.ts` |
| 8 | Authority at run time drifts | Fixed | `test/confirm.test.ts`, `test/event-delivery.test.ts`, `test/tenant.test.ts` |
| 9 | Widget trust | Fixed | `test/widget-escaping.test.ts` |
| 10 | Secrets handling | Fixed. Left: versioned Better Auth secrets, not used | `test/secrets.test.ts` |
| 11 | A cross-tenant leak comes back | Holds, and every new table and tool is in the suite | `test/tenancy/cross-tenant.test.ts`, `test/data-matrix.test.ts` |
| 12 | OAuth weaknesses | Holds, now tested | `test/scopes.test.ts` |

Checked by hand on the deployed server (22 December 2026): a wrong token gets `401`; in Claude, a tool needing `stockroom:admin` was refused and `clear_draft` asked through a form; in ChatGPT, `clear_draft` asked through the two-call fallback, and a second user saw only their own empty company. Both clients appear in `audit_log` under their own client ID.
