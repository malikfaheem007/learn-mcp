# Production plan for step 18

This is the plan for step 18, prompt 2. **Approved on 2026-12-24**, with no custom domain (section 3). Prompts 3 to 6 carry it out, and any change to it is written here first and approved again.

## 1. Three environments

| | **dev** | **staging** | **production** |
| --- | --- | --- | --- |
| What it is for | Building and trying things on my laptop | Testing a release exactly as production will run it, before any client sees it | The server Stockroom's clients connect to |
| How it runs | `cf dev` (mode `development`), on my machine only | `cf deploy --mode staging` | `cf deploy --mode production` |
| Worker name | none: it is not deployed | `learn-mcp-step-18-staging` | `learn-mcp-step-18` (the name the bootcamp asks for) |
| Address | `http://localhost:8787` | `https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev` | the custom domain (section 3), else `https://learn-mcp-step-18.learn-mcp-3.workers.dev` |
| Who deploys it | nobody | CI, after a merge to `main` with the tests green | CI, only after I approve it by hand in GitHub |

The tests keep their own mode, `test`, and their own throwaway Neon branch, as in step 17. They never touch any of the three environments.

## 2. Resources for each environment

Nothing is shared between environments: no database, no KV, no queue and no secret. So a test user or a mistake in staging can never reach production data.

| Resource | dev | staging (new) | production (made in prompt 1) |
| --- | --- | --- | --- |
| **D1** (sign-in data) | local D1 file (Miniflare) | `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` |
| **Neon, shared database** | branch `dev` in a **new** project `learn-mcp-step-18-envs` | the default branch of that new project, named `staging` | branch `step-18` in `learn-mcp-2` |
| **Neon, retail company's own database** | branch `step-18-dev` in `stockroom-tenant-retail-2` | branch `step-18-staging` in `stockroom-tenant-retail-2` | branch `step-18` in `stockroom-tenant-retail-2` |
| **Hyperdrive** | none (`cf dev` uses local connection strings in the git-ignored `.env`) | `learn-mcp-step-18-staging` and `learn-mcp-step-18-staging-retail`, query caching off, as `stockroom_connector` | `learn-mcp-step-18` and `learn-mcp-step-18-retail` |
| **KV** (settings cache) | local | `learn-mcp-step-18-staging-cache` | `learn-mcp-step-18-cache` |
| **Queues** (imports, events, audit, each with a dead-letter queue) | local | the same 6 names with `-staging` after the Worker name, e.g. `learn-mcp-step-18-staging-audit` | `learn-mcp-step-18-order-imports`, `-events`, `-audit` and their `-dlq` |
| **Workflow** (sales report, step 13) | local | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| **Durable Objects** `UserState` (step 11) and `CompanyEvents` (step 15) | local | made automatically for the staging Worker, so its objects are its own | made automatically for the production Worker |
| **Workers AI** (embeddings) | remote | the same account-wide model; it stores nothing | the same |

Why a new Neon project for dev and staging: a free Neon project has at most 10 branches. `learn-mcp-2` has 7 now, steps 19 and 20 need one each, and every test run makes one more for a while. That is all 10, so dev and staging can't go there. The retail project has 3 branches, so its two new ones fit.

**Limits on the third Cloudflare account after this plan:**
- Hyperdrive: 6 of 10. Steps 19 and 20 then need 2 each, which makes 10 of 10, so nothing is left after that.
- D1: 3 of 10.
- Queues: 12. The limit is far above that.

## 3. Custom domain

A custom domain needs a domain whose zone is **active on the same Cloudflare account** (the third one). It is declared in `cloudflare.config.ts`:

```ts
domains: ["mcp.<my-domain>"],  // production mode only
```

`cf deploy` then attaches it and Cloudflare makes the DNS record and the certificate.

- **Production only.** Staging stays on its workers.dev address, so no domain is needed for it.
- **The sign-in issuer changes with it.** `BETTER_AUTH_URL` becomes `https://mcp.<my-domain>`. Tokens issued for the workers.dev address stop working, so Claude and ChatGPT must reconnect once. That is why the domain is set **before** the first production deploy and the client connections.
- **Decision (2026-12-24): I don't own a domain**, and buying one costs money, so production stays on workers.dev. The config is ready for one: `environments.ts` has a `domain` field for each environment (now `undefined`), and `cloudflare.config.ts` adds `domains: [domain]` when it is set.

## 4. Configuration in `cloudflare.config.ts` (done in prompt 3)

- **One switch on `mode`.** It has the cases `development`, `test`, `staging` and `production`, and **any other mode stops with an error**. `cf build` defaults to `production`, so staging is always named on purpose.
- **Each mode returns a complete config.** The CLI does not merge environment blocks the way Wrangler did.
- **Every name comes from one Worker name per mode:**
  - the Worker name;
  - the queue, dead-letter queue and Workflow names;
  - `BETTER_AUTH_URL`;
  - the IDs of the D1, KV and Hyperdrive.

  Then no staging name can point at a production resource.
- **Queue names in the code.** `src/audit.ts`, `src/event-consumer.ts` and `src/import-consumer.ts` hold the production queue names, which the queue handler uses to pick a consumer. They will be changed to match on the part after the Worker name (`-audit`, `-events`, `-order-imports`, `-order-imports-dlq`), so the same code serves both Workers. Tests cover both names.
- **The IDs are in the file.** No ID is a secret. Connection strings and keys never go in this file.
- **npm scripts:**
  - `deploy:staging`, `deploy:production`, `build:staging` and `build:production`.
  - One git-ignored env file per environment for the migration, seed and connector scripts: `.env.step-18-dev`, `.env.step-18-staging`, and `.env.step-18` for production (its name from prompt 1, kept so nothing breaks). `.env.example` lists the names.
  - The names and IDs of each deployed environment live in `environments.ts`, which the config and the scripts both read (the scripts take `--env=staging` or `--env=production`).
- **Unchanged.** `scripts/oracle-check.ts` already reads `STAGING_MCP_URL`. It will point at staging for the release gate.

## 5. Secrets

| Secret | dev | staging | production |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | `.dev.vars` (already made) | a new random value | its own random value |
| `CONFIRMATION_HMAC_KEY` | `.dev.vars` (already made) | a new random value | its own random value |

- **Rules:**
  - Each environment gets its own values. No value is ever used in two environments.
  - The values are made by Node in a temporary file outside the repo and sent with `cf deploy --secrets-file`, then the file is deleted. Or I run `cf workers secrets update` in my own terminal. They never appear in chat, in a commit or in a screenshot.
- **GitHub (prompt 4):**
  - two GitHub Environments, `staging` and `production`. Production has a **required reviewer (me)**: that is the manual approval.
  - Secrets:
    - `CLOUDFLARE_API_TOKEN`: a new token with only the permissions the deploy needs, on the third account only.
    - `CLOUDFLARE_ACCOUNT_ID`.
    - `NEON_API_KEY` and `NEON_PROJECT_ID`: already there, for the test branch.
    - `ANTHROPIC_API_KEY`, for the eval gate. I have no API credits now, so prompt 4 decides how the eval gate runs (see the zero-cost guide) before any key is added.

## 6. Data in each environment

- **Each environment starts empty, and nothing is copied between them.**
- **Setup, done once for each environment:**
  1. D1 migrations.
  2. Neon migrations (`migrate-all`), on both the shared and the retail database.
  3. The `stockroom_connector` password.
  4. Hyperdrive (staging only).
  5. Test users A and B sign up.
  6. Company A is seeded.
- **Production gets only the test users and seed data the oracle needs.** Stockroom has no real clients on this server yet.
- **Revised and approved on 2026-12-27 (prompt 6):** production's Neon branch `step-18` was made from `step-17` when the step was copied, so it already held step 17's test rows (9 companies, 546 orders) and its 16 migrations. They stay. They are fictional, no production user can reach them (production's sign-in database starts with no companies, so no token can name theirs), and the demo company among them is where `db:seed:production` copies company A's sales from. Deleting them would be destructive SQL for no gain.

## 7. Release flow (prompts 4 and 6, outline only)

1. **Every push:** typecheck, the architecture check, the unit tests, and the cross-tenant and cross-user suites on a throwaway Neon branch, as in step 17.
2. **A merge to `main`:**
   - one `cf build --mode staging`, then `cf deploy --prebuilt` to staging;
   - the migrations for staging run first, from my machine (`npm run db:migrate:staging` and `auth:migrate:staging`), not in CI. **Revised and approved on 2026-12-24:** running them in CI would put each database's owner connection string into GitHub. The production migrations run the same way before I approve production.
3. **Before production:**
   - the evals, the oracle comparison and the browser check run against staging;
   - `VERIFICATION.md` is updated for that commit;
   - `REVIEW.md` has no blocking findings.
4. **Production:**
   - I approve it in GitHub;
   - CI builds with `--mode production` and deploys the same commit;
   - Cloudflare keeps the previous version for a one-step rollback.
   - **Revised and approved on 2026-12-27 (prompt 6):** from the second release on, CI uploads the build as a new version tagged `v<package.json version>` and sends it 10% of the traffic (`scripts/rollout.ts start`); going to 100% (`rollout.ts finish`) is a second step after watching the logs, and `rollout.ts rollback` undoes it (`RELEASE.md`, sections 5 to 7). The first release stays one full deploy from my machine with the production secrets, because there is no earlier version to split with.

## 8. What I do by hand

1. Decide the custom domain (section 3).
2. In the Neon console:
   - create the project `learn-mcp-step-18-envs` (no paid plan, no credit offer);
   - add the branches `step-18-staging` and `step-18-dev` in `stockroom-tenant-retail-2`;
   - paste the connection strings into the git-ignored `.env.step-18-staging` and `.env.step-18-dev`, never into chat.
3. Run the two `npm run hyperdrive -- create` commands for staging in my terminal (their requests hold a password).
4. Sign up test users A and B on staging and on production, in separate browsers.
5. Later, in prompt 4: create the Cloudflare API token and the GitHub Environments.

## 9. What this plan does not change

- No tool, schema, widget, skill or tenant rule changes.
- Earlier steps' Workers, databases, branches and Hyperdrive configs are not touched.
- Nothing is deployed until I ask.
