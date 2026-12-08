# Step 07 notes: multi-tenant architecture

Live MCP URL: `https://learn-mcp-step-07.mcp-bootcamp-4821.workers.dev/mcp`

The isolation-model comparison, the decision, how the tenant router is built and the cross-tenant test results are in [TENANCY.md](TENANCY.md). This file covers the deployed server: how I set it up, what I tried in Claude and ChatGPT, and how I confirmed which database each company's queries reached.

## Deployed

- **Worker:** `learn-mcp-step-07`, deployed on 2026-12-08 with a new random `BETTER_AUTH_SECRET`. The secret went through `wrangler deploy --secrets-file` from a temporary file that was deleted straight after, and was never printed.
- **Bindings:**

  | Binding | What it is |
  |---|---|
  | `DB` | D1 `learn-mcp-step-07-auth` (sign-in only) |
  | `HYPERDRIVE` | The shared database: Neon branch `step-07` |
  | `HYPERDRIVE_RETAIL` | The dedicated database: Neon project `stockroom-tenant-retail`, branch `production` |
  | `CACHE` | KV, holding company settings for 5 minutes |

- **Hyperdrive:** both configs connect as `stockroom_connector` (no `BYPASSRLS`), with query caching **disabled** (checked with `wrangler hyperdrive get`).
- **Smoke test:**
  - `/mcp` without a token gives `401` with `resource_metadata`.
  - The protected-resource metadata gives `200`.
  - `/sign-in`, `/select-company` and `/invitations` each give `200`.

### Setting up the two test companies

| | User A | User B |
|---|---|---|
| Signed up through | Claude | ChatGPT |
| Personal company | "Malik Faheem's company" (`kX1u…`) | "faheem's company" (`a8ad…`) |
| Role there | admin | admin |
| Tier | shared | dedicated (`RETAIL`) |
| Seeded with | `npm run db:seed:step-07 -- <A's org id>` | `npm run tenant:tier:step-07 -- <B's org id> dedicated RETAIL`, then `npm run db:seed:step-07 -- <B's org id> --database RETAIL` (the seed script's new `--database` option writes to `TENANT_DATABASE_URL_RETAIL`) |
| Later also | | Invited into A's company as a **member**, so B belongs to two companies |

To make B a member of A's company:
1. A invited B with `invite_member`.
2. No email is sent, so I verified B's address with `npm run user:verify-email:step-07 -- <email>`.
3. B accepted on `/invitations`.

## What I tried in Claude and ChatGPT

Only the `Stockroom Step 07` connector was switched on in each chat. My first try went to the wrong connector (other Step 07 servers in my account had the same kind of tools), and the database showed nothing had changed. So check that only this connector is on.

| # | Client, user, company | What I asked | What happened | Database it reached |
|---|---|---|---|---|
| 1 | Claude, A, A's company (admin) | Create an order for customer 1 | SO-1061 created | `HYPERDRIVE` write |
| 2 | ChatGPT, B, B's company (admin) | Same | B's own SO-1061. Order numbers are per company. | `HYPERDRIVE_RETAIL` write |
| 3 | Claude, A | Create SO-1062, list 3 per page, show `next_cursor` | SO-1062 at the top, cursor shown | `HYPERDRIVE` |
| 4 | ChatGPT, B | Is there an SO-1062? | Not found. B's newest is SO-1061. | `HYPERDRIVE_RETAIL` |
| 5 | ChatGPT, B | `list_orders` with **A's cursor** | **Refused:** "That cursor was made for another person or company", `isError: true` | none (refused before any row was read) |
| 6 | Claude, A (admin) | Set settings PKR, July, 50000 | Saved | `HYPERDRIVE` write |
| 7 | ChatGPT, B | Show my settings | "Not set". A's PKR is not visible. | `HYPERDRIVE_RETAIL` |
| 8 | Chrome, A signed in | Open `/invitations` | "No open invitations": an invitation shows only to its own email | n/a |
| 9 | Chrome, B signed in | Accept the invitation | "You are now a member of Malik Faheem's company" | D1 |
| 10 | ChatGPT, B, reconnected, picked A's company | Which company, role, 3 latest orders | Malik Faheem's company, **member**, SO-1062 at the top, totals in PKR | `HYPERDRIVE` |
| 11 | ChatGPT, B (member) | `update_company_settings` currency USD | **Refused** by the server: "Not allowed (403): only company admins can change company settings, and your role is "member"" | none |
| 12 | ChatGPT, B, reconnected, picked B's company | Change settings to USD, January, 25000, list 3 orders | Admin, saved, newest order SO-1061 (no SO-1062) | `HYPERDRIVE_RETAIL` write |
| 13 | Claude, reconnected as B, picked A's company | Which company, role, 3 latest orders | Malik Faheem's company, member, SO-1062 at the top | `HYPERDRIVE` |

Screenshots: [claude.png](claude.png) and [chatgpt.png](chatgpt.png).

### The company picker on the deployed server

A picker that works locally can loop once deployed. I watched every reconnect in `wrangler tail`. Each time, the flow ran **once** and returned to the client:

```
GET  /api/auth/oauth2/authorize
GET  /select-company                    the picker, shown once
POST /api/auth/organization/set-active  the company I picked
POST /api/auth/oauth2/continue          back into the OAuth flow
GET  /consent -> POST /api/auth/oauth2/consent
POST /api/auth/oauth2/token
```

- **Consent is per client, user and company.** After I picked A's company in ChatGPT, D1 had a new consent row for (ChatGPT, A's company) beside the old one for B's company.
- **Consent is not asked twice.** When I later picked B's company again, the consent page was skipped, because that consent already existed.
- **Switching company needs a real disconnect.** My first "reconnect" in ChatGPT only refreshed the token (`POST /api/auth/oauth2/token`, no `authorize` or picker), and the token kept B's company. A refresh token keeps the company chosen when the connection was made, so switching company needs a real **Disconnect** and **Connect**. In ChatGPT that is Settings → Integrations → **Plugins** → Stockroom Step 07. This is by design: a token speaks for one company for its whole life, and there is no switch-company tool.

## Which database each company's queries reached

There are three independent checks, and they agree.

**1. One log line per transaction.** `forTenant` in [src/db.ts](src/db.ts) logs the company, the database binding, read or write, the outcome and the time. It never logs a query, a value or a row:

```json
{"event":"db.transaction","org":"kX1u…","database":"HYPERDRIVE","write":true,"outcome":"ok","ms":2751}
{"event":"db.transaction","org":"a8ad…","database":"HYPERDRIVE_RETAIL","write":true,"outcome":"ok","ms":816}
```

To see the lines, use either of these:
- live: `npx wrangler tail learn-mcp-step-07 --format pretty`;
- later: the Cloudflare dashboard → Workers & Pages → `learn-mcp-step-07` → **Logs**, filtered on `db.transaction` (Workers Logs is on through `observability` in wrangler.jsonc).

Totals over the whole test session:

| Company | Database | Reads | Writes |
|---|---|---|---|
| A (`kX1u…`) | `HYPERDRIVE` (shared) | 4 | 3 |
| A (`kX1u…`) | `HYPERDRIVE_RETAIL` | **0** | **0** |
| B's own (`a8ad…`) | `HYPERDRIVE_RETAIL` (dedicated) | 13 | 2 |
| B's own (`a8ad…`) | `HYPERDRIVE` | **0** | **0** |

Two of B's reads ended as `error`: the two cursor refusals in test 5 and the try before it, which threw inside the transaction.

When B worked in A's company, the lines show **A's** company and `HYPERDRIVE`. The database follows the company in the token, not the person.

**2. Counting rows in each database as the owner,** with the company set for each count, because row-level security is forced on the owner too:

| Database | Company A | Company B |
|---|---|---|
| shared (`step-07`) | 62 orders (last SO-1062), settings PKR/7/50000 | 0 orders, no settings, tenants row `dedicated / HYPERDRIVE_RETAIL` |
| retail (dedicated) | 0 orders, no settings | 61 orders (last SO-1061), settings USD/1/25000 |

**3. Hyperdrive metrics.** In the Cloudflare dashboard (Storage & Databases → Hyperdrive), the query counts of `learn-mcp-step-07` and `learn-mcp-step-07-retail` rise with A's and B's tests respectively. In Neon, each project's **Monitoring** page shows its own activity.

## Commands

```bash
npm run deploy                                                  # or wrangler deploy --secrets-file <temp file> the first time
npm run db:migrate:step-07                                      # every tenant database: shared and each TENANT_DATABASE_URL_<NAME>
npm run db:seed:step-07 -- <org id> [--database RETAIL]         # copy the demo sales into a company
npm run tenant:tier:step-07 -- <org id> dedicated RETAIL        # move a company (refused if it still has rows)
npm run user:verify-email:step-07 -- <email>                    # no email is sent, so the operator verifies
npx wrangler tail learn-mcp-step-07 --format pretty             # watch db.transaction lines live
```

## Reflection

- **What I learned:** In this step I learned how one company's data is kept from reaching another company.
- **What was hard, and how I got past it:** It was very hard; all of it was hard, most of all the part with the "+" email. I got through it with the help of an AI agent.
- **What I will learn next on my own:** Next I will learn step 08.
