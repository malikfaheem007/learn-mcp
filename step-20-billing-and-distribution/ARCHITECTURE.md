# Architecture: the boundaries of this server

This server is written mostly by a coding agent, so nobody reads every line. The control is its shape instead: a few boundaries that every change must stay inside (book lesson 15.10). Each rule below says what it protects, which files it allows, and how it is checked.

`scripts/check-architecture.sh` checks every rule that a text search can check, and CI runs it on every push. It prints each break with the rule, file and line, and exits with an error. What a search can't see is listed at the top of the script and covered by tests instead.

**Who changes these rules.** I do. An agent may propose a change to a rule, but a rule and the code it governs never change in the same commit: first the rule (with the reason), then the code, or the other way round, so each commit can be reviewed on its own.

## The folders

| Folder | What it is | Runs where |
|---|---|---|
| `src/` | the Worker: the MCP server, its tools, resources, consumers, Durable Objects and Workflow | Cloudflare |
| `widgets/` | the React widgets, built into `widgets/dist` and served as `ui://` resources | the client's sandboxed iframe |
| `skills/` | the skills, packed into `skills/dist` | served by the Worker |
| `scripts/` | migrations, seeding, embedding, evals and other jobs | my machine (or CI) |
| `test/` | unit and integration tests | the Workers runtime under Vitest |

## The rules

### 1. Only `src/db.ts` opens a transaction or sets the tenant

Every database call goes through `forTenant` (or the service helpers beside it) in `src/db.ts`. That is the one place that makes a client, runs `BEGIN`, `COMMIT` and `ROLLBACK`, and sets the company for row-level security with `set_config('app.tenant_id', ..., true)`. A tool gets a `Db` handle that is already inside a transaction for the caller's company.

**Why:** if any other file could open a transaction, it could forget to set the tenant, and row-level security would then hide every row, or, with the wrong role, show every company's.

**Checked:** `new Client(`, a quoted `BEGIN`, `START TRANSACTION`, `COMMIT` or `ROLLBACK`, and `set_config('app.tenant_id'` anywhere in `src/` outside `src/db.ts`. `src/search.ts` sets `hnsw.iterative_scan` with `set_config` inside a `forTenant` transaction; that is a search setting, not the tenant, and is allowed.

### 2. In `src/`, only `src/db.ts` imports the database driver

Tools, resources, consumers and widgets never import `pg`. They use the `Db` type and `forTenant` from `src/db.ts`. Scripts in `scripts/` run on my machine with the owner's connection string and may import `pg`; they are not part of the Worker.

**Why:** a file that has the driver can open its own connection, outside rule 1.

**Checked:** an import of `pg` (`from "pg"`, `require("pg")`, `import("pg")`, type imports included) in `src/` or `widgets/` outside `src/db.ts`.

### 3. KV keys and Durable Object names come only from the tenant helpers

`tenantKey(ctx, ...)` builds every KV key and `tenantObjectName(ctx)` every Durable Object name (`src/tenant.ts`). Both start with `org:<orgId>`, from the verified token, never from tool input.

**Why:** a key or name built by hand could leave out the company, and one company's cached settings or draft would then be served to another.

**Checked:** in `src/`, any `idFromName(`, `idFromString(` or `newUniqueId(`; any `getByName(` without `tenantObjectName(` on the same line; any `env.CACHE` call with a quoted key; and any file that uses `env.CACHE` without using `tenantKey`.

### 4. Each secret is read in one place

| Secret | Read only in |
|---|---|
| `BETTER_AUTH_SECRET` | `src/auth.ts` (`src/auth.cli.ts` holds a fake one, only for generating the schema) |
| `CONFIRMATION_HMAC_KEY` | `src/confirm.ts` |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | `src/stripe.ts` (step 20) |
| a Hyperdrive `connectionString` | `src/db.ts` |
| `ANTHROPIC_API_KEY`, `MCP_ACCESS_TOKEN` | never in `src/` or `widgets/`: only `scripts/evals.ts` |

**Why:** the fewer places hold a secret, the fewer places can log it, return it or send it somewhere.

**Checked:** each name in `src/` and `widgets/` outside the files above.

### 5. Folders import only in one direction

- `widgets/` never imports from `src/`. A widget runs in the client's iframe and must not carry server code.
- `src/` never imports from `scripts/`, `test/` or `evals/`. It may import only the built `widgets/dist` and `skills/dist`.
- `scripts/` and `test/` may import from `src/`.

**Why:** a server file that imported a test helper or a script would ship it to Cloudflare, and a widget with server code could leak how the server works.

**Checked:** import paths in `widgets/` that reach `src/`, and in `src/` that reach `scripts/`, `test/` or `evals/`.

### 6. No tool takes a company or user ID

The company and the user come only from the verified token (`src/tenant.ts`). No tool's input schema has a field such as `orgId`, `org_id`, `userId`, `user_id`, `company_id` or `tenant_id`. The one schema with `orgId` and `userId` is `TenantEnvelope` in `src/tenant.ts`, which queue messages and Workflow runs carry, and which every handler checks again before it touches data.

**Why:** a tool that took a company ID would let any user ask for another company's data.

**Checked:** a Zod field with one of those names anywhere in `src/` outside `src/tenant.ts`. `test/tenant.test.ts` ("no tool takes a company or a user from its arguments") also checks every tool's listed schema at run time, for any field whose name contains org, company, tenant or user.
