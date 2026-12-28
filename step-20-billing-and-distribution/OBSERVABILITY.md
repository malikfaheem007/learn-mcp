# Observability: where to look when something breaks

This server is `learn-mcp-step-20`, the Stockroom sales assistant's MCP server on Cloudflare Workers. When a user says "it didn't work", this page says where to look and what each record means.

There are three places to look:

1. **Workers Logs**: one JSON line per event, kept by Cloudflare and searchable by field.
2. **Traces**: one trace per request, made of named spans, showing where the time went.
3. **The audit log**: the `audit_log` table in each company's database, one row per tool call, kept for good.

Logs and traces are turned on in `cloudflare.config.ts` (`observability`). Every request is logged and traced (`headSamplingRate: 1`), and query strings are removed from logged URLs (`redactQueryString`), because the sign-in pages carry OAuth codes in them. Lower the sampling rates once traffic grows.

## What is never recorded

No log line, span or audit row holds a tool's arguments, a result's text, a query, a row, a token, a secret, an email address or a person's or customer's name. People are recorded by opaque IDs (`user`, `org`); who an ID belongs to is looked up in the sign-in database only when needed. A database error is recorded by its SQLSTATE code and the table or constraint it names, never by its message, because Postgres messages quote values (`src/tool-result.ts`, `logFailure`). The one argument that is logged is `show_dashboard`'s choice of panels (`dashboard.shown`): names from the server's own fixed list of 16, like a tool's name, and a month count, never its title or dates. `test/secrets.test.ts` and `test/unit/observability.test.ts` check this.

## The log lines

Every line is one JSON object with an `event` field. Filter on it.

| `event` | Written by | When | Fields |
|---|---|---|---|
| `mcp.request` | `src/index.ts` | every `/mcp` request with a valid token, before any scope check | `org`, `client`, `method`, `name` (the tool or resource) |
| `audit` | `src/audit.ts` (from `src/call-guard.ts`) | **every tool call**, and every audited method | `org`, `user`, `request`, `client`, `action` (the tool), `result`, `ms`, and `error_type` if it failed |
| `db.transaction` | `src/db.ts` | every Neon transaction | `org`, `database` (`HYPERDRIVE` or a dedicated binding), `write`, `outcome`, `ms` |
| `failure` | `src/tool-result.ts` | an unexpected failure that was caught | `where` (the tool or step), then `code`, `table`, `constraint`... or `error` (a class name) |
| `confirmation.refused` | `src/confirm.ts` | a confirmation that was forged, expired, reused or someone else's | `tool`, `org`, `reason` |
| `audit.batch` | `src/audit.ts` | the audit queue consumer saved, or threw away, a batch | `actor`, `org`, `outcome`, `lines` |
| `import.batch` | `src/import-consumer.ts` | a bulk import batch was processed | `outcome`, `actor`, `org`, `request`, `import`, `saved`, `failed`, `skipped` |
| `events.delivery` / `events.batch` / `events.reminder` | the events consumer and Durable Object | webhook deliveries and the events queue | `actor`, `org`, counts and outcomes |
| `dashboard.shown` | `src/dashboard-tools.ts` | a dashboard was built and returned | `org`, `request`, `metrics` (the panel names, from the server's fixed list), `months`. For scoring the dashboard eval (`evals/dashboard-manual-pass.md`); never the title, dates or figures |
| `report.stopped` | `src/report-workflow.ts` | a sales report Workflow stopped before publishing | `actor`, `org`, `report`, `status` |

**`result`** is one of `ok`, `error`, `rate_limited`, `confirmation_needed`, `input_required` or `task_created`. **`error_type`** says what kind of failure it was:

| `error_type` | Means | Look next at |
|---|---|---|
| `unavailable` | Neon, Workers AI, a queue or a Workflow couldn't be reached | the `failure` and `db.transaction` lines with the same `request` |
| `not_allowed` | the user's role doesn't allow it (403) | nothing is broken: the user isn't an admin |
| `rate_limited` | a rate limit refused it before it did anything | the user's call rate |
| `refused` | bad input, not found, or a business rule | nothing is broken: the tool said why |
| `exception` | the tool threw | a bug: the trace and the `failure` line |

Besides these, Workers Logs has Cloudflare's own invocation log for every request, queue batch, alarm and Workflow step, with the status code and CPU time.

## The spans

Workers traces show every request and every call to a binding by themselves. The custom spans (`src/observability.ts`, `inSpan`) add names from this server, so a slow or failing request says which tool and which database it waited on.

| Span | Around | Attributes |
|---|---|---|
| `tool.call` | every tool call (`src/call-guard.ts`); the spans below nest under it | `tool`, `org`, `user`, `request` |
| `db.transaction` | every Neon transaction (`forTenant`, `src/db.ts`) | `org`, `database`, `write` |
| `queue.send` | every message sent to a queue: `audit`, `events`, `order-imports` | `queue`, `org`, `messages`, `delay_seconds` |
| `workflow.create` / `workflow.get` / `workflow.status` / `workflow.send_event` / `workflow.terminate` | every call to the sales-reports Workflow | `workflow`, `org`, `event` |

A span ends with status `ok` or `error`. A failed span records the error's class name (and SQLSTATE code) only.

## How to look

**In the dashboard.** Workers & Pages, `learn-mcp-step-20`, **Observability**. **Events** searches the log lines (for example `event = audit` and `error_type = unavailable`). **Traces** lists requests; open one to see its spans on a timeline.

**From the terminal** (ask Claude to run these; `docs/cloudflare-cli-with-your-agent.md`):

```bash
# Live: every log line and span as it happens. Stop with Ctrl+C.
npx cf observability tail --worker learn-mcp-step-20

# Live, failures only.
npx cf observability tail --worker learn-mcp-step-20 --filters '{"filterCombination":"and","filters":[{"key":"event","type":"string","operation":"eq","value":"failure"}]}'

# The last hour's tool calls (timeframe in milliseconds since 1970).
npx cf o11y telemetry query --query-id tool-calls --view events --limit 100 \
  --timeframe-from <start-ms> --timeframe-to <end-ms> \
  --parameters-filters '[{"key":"event","type":"string","operation":"eq","value":"audit"}]'
```

**The audit log**, for "who did what, and when", over any period: a read-only query on the company's own database, for example `SELECT at, user_id, client_id, action, result, duration_ms FROM audit_log WHERE at > now() - interval '1 day' ORDER BY at`. It has no `error_type`: that is in the logs only.

## When something breaks

| The symptom | Where to look | What it usually is |
|---|---|---|
| A tool says "couldn't answer just now" | `audit` with `error_type = unavailable`, then the `failure` and `db.transaction` lines with the same `request` | Neon or Hyperdrive away (`outcome: error`), or a migration missing (`code` 42P01, 42703) |
| A tool is slow | Traces: open the request, compare the `tool.call` span with the `db.transaction` spans under it | most of the time is in the database; a tool with many transactions; a cold Neon branch |
| A tool call shows nothing at all in `audit` | `mcp.request` for the same time | no `mcp.request`: the client never called (see the next row). `mcp.request` without `audit`: refused before the tool ran, usually 403 insufficient_scope for an admin tool |
| The client shows "Reconnect" | `mcp.request` with the admin tool's `name` and no `audit` line | the token lacks `stockroom:admin` (step 16 scopes): the user reconnects to grant it |
| The client answered without the server | nothing in `mcp.request` at that time | the app wasn't attached in ChatGPT, or the model chose not to call a tool (`evals/manual-pass.md`) |
| Audit rows are missing from the table | `audit.batch` lines, and the `learn-mcp-step-20-audit-dlq` queue | the consumer can't reach Neon and is retrying, or lines went to the dead-letter queue |
| A bulk import stalls | `import.batch` lines, `get_import_status`, the `order-imports-dlq` queue | rows failing validation, or the consumer retrying |
| A sales report never finishes | `get_report_status`, `report.stopped`, the `workflow.*` spans, Workflows in the dashboard | the Workflow waiting for approval, stopped because the user lost their role, or failing a step |
| A webhook never arrives | `events.delivery` lines | the endpoint failing the challenge, 4xx or 5xx, or the subscriber no longer allowed |
| Someone says they saw another company's data | `audit` and `mcp.request` by `org`, then the audit log | `test/tenancy/` must still pass; a leak fails the step |
