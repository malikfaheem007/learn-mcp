# Distribution: listing Stockroom in Claude's and ChatGPT's directories

Step 20, prompt 6. This is the submission pack for the Stockroom sales assistant (`learn-mcp-step-20`): the checklists each directory reviews, filled in against this server, the privacy policy and terms drafts, the plan for reviewers' test accounts, the screenshots, the setting a ChatGPT listing needs, and what is still missing.

Nothing has been submitted. Stockroom is the bootcamp's fictional client, and the step asks for the pack, not a submission.

Sources, read on 29 December 2026:

- Claude: [Submitting to the Connectors Directory](https://claude.com/docs/connectors/building/submission), [Review criteria](https://claude.com/docs/connectors/building/review-criteria), [Directory or custom connector](https://claude.com/docs/connectors/building/directory-vs-custom) and [Authentication](https://claude.com/docs/connectors/building/authentication). None shows a last-updated date.
- OpenAI: [Upload and submit your plugin](https://developers.openai.com/plugins/deploy/submission) and [Plugin guidelines](https://developers.openai.com/plugins/plugin-guidelines). Neither shows a date.
- The `build-mcp-app` skill's directory checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`).
- The book: [MCP Apps field guide, F2](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/field-guide-mcp-apps/#f2-the-interactive-connector-checklist) and [20.16, Product reference](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/how-todays-tools-realize-it/#product-reference), both dated 26 November 2026.

Status marks: ✅ done and checked, 🟡 partly done or to confirm, ❌ missing.

## 1. The listing

| Field | Claude limit | ChatGPT limit | Draft |
| --- | --- | --- | --- |
| Name | 100 characters | `displayName`, 30 | **Stockroom** |
| One-liner | 200 | `shortDescription`, 30 | Claude: "Ask about your company's sales, orders and reports, and see them as charts and dashboards." ChatGPT: "Sales data for distributors" (27) |
| Description | 2,000 | `longDescription`, 4,000 | See below |
| Categories | 1 to 5 | one `category` | Business, Productivity, Data and analytics |
| Developer | company name and website | `developerName`, 80 | Stockroom (fictional) |
| Slug | permanent once published | none | `stockroom` |

**Description (draft, 760 characters):**

> Stockroom connects Claude to your company's sales data in Stockroom, the back-office system for distributors and retailers. Ask in plain words: "How did we do last quarter?", "Show me my sales dashboard", "Which customers bought the most tea?". Stockroom answers from your own company's orders, products and customers, and shows charts, tables and dashboards right in the chat. You can also draft and submit orders, import orders from a CSV file, build yearly sales reports for an admin to approve, and search your company's sales policies. Everything is scoped to the company you sign in to: Stockroom never shows one company's data to another. Writes ask before they change anything, and admin-only actions stay with admins.

The description promotes no price, plan or upgrade (OpenAI 1.3 forbids it in descriptions, and Claude's review rejects descriptions that "promote products and services").

**Use cases** (Claude's "Use cases" step): sales questions and summaries; dashboards and charts; orders (look up, draft, create); bulk order import; yearly sales reports with approval; searching sales policy. **Reads and writes.** Users need a Stockroom company account; an admin invites them.

## 2. Claude's Connectors Directory

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| C1 | Remote server over HTTPS | ✅ | `https://learn-mcp-step-20.learn-mcp-3.workers.dev/mcp` after prompt 7's deploy; Streamable HTTP |
| C2 | OAuth 2.0 for a service that acts on a user's account | ✅ | Better Auth with the MCP plugin: PKCE S256, CIMD client IDs, Dynamic Client Registration off, strict refresh-token rotation (`src/auth.ts`). Claude uses `oauth_cimd` |
| C3 | 401 with `WWW-Authenticate: Bearer resource_metadata=...`; `resource` equals the MCP URL exactly; issuer first in `authorization_servers` | ✅ | Steps 4 and 16; `test/auth.test.ts` |
| C4 | `/token` accepts form-encoded bodies; refresh errors are `invalid_grant`; endpoints answer within 10 s (refresh 30 s) | 🟡 | Form encoding and `invalid_grant` come from Better Auth; timing to be measured on the deployed server in prompt 7 |
| C5 | Every tool has a `title` and `readOnlyHint` or `destructiveHint` | ✅ | `test/directory.test.ts`: every listed tool has a title and all three hints as explicit booleans |
| C6 | Tool names of 64 characters or fewer | ✅ | Same test (snake_case, unique) |
| C7 | Read and write tools separate; no catch-all tool with a `method` parameter | ✅ | One tool per operation; `answer_business_question` takes a named question, not SQL (step 5) |
| C8 | Descriptions say exactly what a tool does and when; no prompt injection, nothing that tells Claude to promote products | 🟡 | Descriptions are written for the model and tested in `evals/`. `upgrade_plan`'s description lists the plans and prices because that is what the tool sells; `test/directory.test.ts` checks no other tool mentions a price. To confirm with Anthropic that this counts as describing, not promoting |
| C9 | Valid input succeeds; errors are specific and actionable | ✅ | Zod on every input; every refusal says what to do next (steps 2 and 16); `test/input-schemas.test.ts` |
| C10 | Responses reasonably sized | ✅ | Paginated lists, top-N summaries, 25-row pages |
| C11 | No conversation data beyond what a tool needs; no reading Claude's memory or chat history | ✅ | Tools take only their own fields; the audit log keeps no arguments (step 16) |
| C12 | Own first-party API; server domain matches the service | 🟡 | The data is Stockroom's own (Neon). The server runs on `workers.dev`; a listing should use a Stockroom domain (see section 9) |
| C13 | No money or asset transfers; no AI image, video or audio generation | ✅ | Charts are drawn, not generated. Payment happens on Stripe's page, outside the chat; the server never moves money |
| C14 | MCP Apps: carousel screenshots, 3 to 5 PNGs at least 1,000 px wide, cropped to the app response, prompt text given separately | ❌ | Planned in section 8, taken in prompt 7 |
| C15 | Allowed link URIs for `ui/open-link` (origins you own) | ✅ | The widgets open no links. The Checkout link is opened by URL elicitation, outside the widgets, and Stripe's origin can't be listed because Stockroom doesn't own it, so users confirm it |
| C16 | Documentation URL (public by the publish date) | ❌ | Section 9 |
| C17 | Privacy policy URL | ❌ | Draft in section 5; not hosted yet |
| C18 | Support contact, company name and website, review contact | ❌ | Section 9 |
| C19 | Icon | ❌ | Section 9 |
| C20 | Tested as a custom connector, every tool | 🟡 | Every step from 1 to 19 was tested in Claude; step 20's new tools are tested in prompt 7 |
| C21 | Test access for Verified review, sent by email when asked, never in the portal | ✅ planned | Section 7 |
| C22 | Data handling: own API, no health data, no sponsored content | ✅ | Business sales data only |
| C23 | Compliance acknowledgments (directory guidelines, first-party APIs, financial transactions, AI media, prompt injection, conversation data, public documentation) | 🟡 | All true of this server except public documentation (C16) |
| C24 | Submitted from a paid Claude plan by an Owner or someone with the Directory permission | ❌ | Section 9 |

**The badge.** A connector with screens gets the "Interactive" badge (book 20.16). Embedded websites and entry points need the **Verified** label, which comes from human review; Stockroom needs neither.

## 3. ChatGPT's plugin directory

| # | Requirement | Status | Evidence |
| --- | --- | --- | --- |
| G1 | Verified developer identity (individual or business) in the organization settings | ❌ | Section 9 |
| G2 | Plugin ZIP with `plugin.json`: `interface` (name, descriptions, developer, category, logo, website, support, privacy and terms URLs, up to three default prompts) | 🟡 | Draft in section 8; the URLs and logo don't exist yet |
| G3 | Auth in the ZIP: `oauth` with `authorizationUrl`, `tokenUrl` and `client.mode: cimd`; no API keys, bearer tokens or server headers | ✅ | Section 8. OAuth only, CIMD, HTTPS |
| G4 | Domain verification: the token as plain text at `/.well-known/openai-apps-challenge` on the MCP host | ❌ | The Worker doesn't serve it yet (section 9) |
| G5 | Public URLs identify the same publisher as the submission | ❌ | Needs a Stockroom domain (section 9) |
| G6 | Commerce, 5.1: no plans shown, no upgrades promoted, no checkout links, no digital subscriptions sold | ✅ with the setting | `BILLING_LINKS=off` (section 4). `review.commerce: false` |
| G7 | 5.3: any checkout outside the plugin, on the developer's own domain | ✅ | With links off there is no checkout at all |
| G8 | 6.1: unique, verb-based names; descriptions cover purpose, when to use, limits and side effects | ✅ | Tool descriptions and `test/directory.test.ts` |
| G9 | 6.2: one operation per tool, no generic executor | ✅ | As C7 |
| G10 | 6.3: `readOnlyHint`, `destructiveHint` and `openWorldHint` explicit on every tool | ✅ | `test/directory.test.ts` |
| G11 | 6.5: a CSP limited to what the plugin needs | ✅ | Every widget is one self-contained file and declares no outside domain (`src/widgets.ts`) |
| G12 | 4.1: privacy policy covering data categories, purposes, recipients, retention and user controls | 🟡 | Draft in section 5; two retention decisions are open (section 9) |
| G13 | 4.2: no card data, health data, government IDs or secrets collected | ✅ | Card details go only to Stripe; no tool asks for a password, key or code |
| G14 | 4.4: the sign-in shows every permission asked for, no more than needed | ✅ | The consent page lists the scopes asked for (step 16): read, write, admin, events |
| G15 | 1.4: a fully featured demo account with sample data, no MFA, no new sign-up | ✅ planned | Section 7 |
| G16 | Review details: 5 positive and 3 negative test cases, run with the test account | ✅ drafted | Section 7 |
| G17 | Review details: a demo video URL and release notes | ❌ | Recorded in prompt 7 |
| G18 | 1.3: the name doesn't end in "MCP", "MCP Server" or "Plugin" | ✅ | "Stockroom" |
| G19 | 3.2: suitable for ages 13 and up | ✅ | Business data only |

## 4. The setting for a ChatGPT listing: `BILLING_LINKS`

OpenAI's guidelines, section 5.1, allow a plugin to say that something isn't available on the user's current plan, and allow a link to a purely informational plans page. They don't allow showing plans, promoting upgrades, starting a subscription or linking to checkout, and section 5.1 excludes selling digital subscriptions at all.

So the server has one plain-text setting, `BILLING_LINKS` (`cloudflare.config.ts`), built in this prompt:

| | `on` (this step's server, Claude listing) | `off` (a ChatGPT listing) |
| --- | --- | --- |
| Monthly limits, counted on every call | Same | **Same** |
| A refused call | `Plan limit reached (402)`, the count, the reset date, the `/plans` link and, for admins, "call upgrade_plan" | `Plan limit reached (402)`, the count, the reset date and "That is all the Free plan allows." No link, no upgrade |
| `get_my_plan` | Plan, price, status, usage, plans link, `can_upgrade` | Plan name, status and usage; no price, no plans link, `can_upgrade: false` |
| The plan card | Shows the price and "To upgrade, ask in the chat" | No price and no upgrade line |
| `upgrade_plan` | Offered (owners and admins) | **Not registered at all** |
| Big work asks first (25% or more of a limit) | Same | Same |

Tests: `test/unit/usage.test.ts` checks that, with links off, a refusal still starts with the plan-limit words, names the count, and mentions no upgrade, `/plans` or URL for any role, and that only `get_my_plan` is registered.

**How a ChatGPT listing would run it:** a second Worker of the same step, for example `learn-mcp-step-20-chatgpt` on its own hostname, with the same D1, Neon branches, Hyperdrive configs and queues, and `BILLING_LINKS: "off"`. Companies pay on Stockroom's own website, outside ChatGPT; a user who signs in to a company that has already paid uses its plan in ChatGPT too (allowed by 5.1). Not built here: it is a second deployment, and the step deploys only in prompt 7. A second Worker that consumes the same queues would take the first one's messages, so it would get queues of its own, or consume none and leave background work to the main Worker.

## 5. Privacy policy (draft)

*A draft for Stockroom to review with a lawyer. The bracketed parts are decisions still to make.*

**Stockroom privacy policy for the Stockroom connector (Claude and ChatGPT).** Last updated [date].

**Who we are.** Stockroom [legal name, address] provides back-office software for distributors and retailers. This policy covers the Stockroom connector: the service at [stockroom domain]/mcp that Claude and ChatGPT call on your behalf. Contact: [privacy@stockroom domain].

**What we collect, and why.**

| Data | Why | Where it is kept |
| --- | --- | --- |
| Your account: name, email address, password (stored only as a hash), your company and your role | To sign you in and to know which company's data you may see | Cloudflare D1 |
| Sign-in records: sessions, access tokens (1 hour) and refresh tokens (30 days), the AI app you connected | To keep you signed in, and to let you or your admin revoke access | Cloudflare D1 |
| Your company's business data: customers, products, orders, imports, sales reports, sales-policy documents and their search index | To answer your questions and do the work you ask for | Neon Postgres, in your company's rows (or a database of its own on enterprise plans) |
| Short-lived working data: order drafts, rate-limit and plan-usage counters, event subscriptions | To run drafts, limits and notifications | Cloudflare Durable Objects |
| An audit log: for each request, your company, an opaque user ID, the AI app, the tool used, the time, how it ended and how long it took. Never what you asked, the answer, your name or your email | Security and accountability for your company | Neon, in your company's rows |
| Operational logs: the same kind of fields, with opaque IDs only | To keep the service running and fix faults | Cloudflare Workers Logs |
| Billing: the plan, Stripe customer and subscription IDs and their status | To apply the plan your company paid for | Neon. **Card details go only to Stripe; we never see or store them** |

We don't collect your conversations with Claude or ChatGPT. The AI app sends us only what a tool needs (for example, a date range), and we don't read the app's memory or chat history.

**Who we share it with.** Our processors, only to run the service: Cloudflare (hosting, storage, logs, and Workers AI, which turns policy text and searches into search vectors), Neon (database) and Stripe (payments). We don't sell personal data or use it for advertising. A webhook URL that an admin of your company adds receives the events that admin chose.

**How long we keep it.** Account data: while your account exists. Company data: while your company's subscription exists, and [30] days after it ends, then deleted. Audit log: [12 months]. Operational logs: [as long as Cloudflare keeps Workers Logs on our plan]. Billing records: as long as tax law requires.

**Your choices.** You can disconnect Stockroom in Claude or ChatGPT at any time, which stops all access. Your company's admins can remove you, which takes effect on your next request. To see, correct or delete your personal data, write to [privacy@stockroom domain]; [we answer within 30 days].

**Security.** Data is encrypted in transit. Each company's rows are separated by row-level security in the database, and every request is checked against your current membership and role.

**Children.** Stockroom is a business service, not meant for children under 13.

**Changes.** We will post changes here and update the date above.

## 6. Terms of service (draft)

*A draft for Stockroom to review with a lawyer.*

**Stockroom connector terms.** Last updated [date].

1. **The service.** The Stockroom connector lets an AI app you choose read and act on your company's Stockroom data within your role. It is part of the Stockroom service and these terms add to [Stockroom's main terms].
2. **Accounts.** You use the connector with an account your company's admin gave you. You are responsible for what is done with your sign-in. Admins decide who belongs to the company and what role each person has.
3. **Your company's data.** Your company owns its data. We use it only to provide the service, as the privacy policy says.
4. **AI apps.** The AI app (Claude, ChatGPT or another) is provided by its own company under its own terms. Check what it proposes before you confirm an action: the connector asks before it changes data, but you decide.
5. **Plans and limits.** Each company has a plan with monthly limits. When a limit is reached, further requests are refused until the next month or until the plan changes. Plans are bought on Stockroom's website, and payment is handled by Stripe.
6. **Acceptable use.** Don't try to reach another company's data, overload the service, get around its limits or use it for anything unlawful.
7. **Availability.** We aim to keep the service available but don't promise it will never be interrupted.
8. **Liability.** [To be written with counsel.]
9. **Ending.** You can stop using the connector at any time. We may suspend access that breaks these terms.
10. **Contact.** [support@stockroom domain].

## 7. Test accounts for reviewers

Both directories ask for a dedicated test account with sample data that works without MFA, email codes or magic links, and never a real user's account. The credentials never go in this repo, the ZIP or Claude's portal: Claude's reviewers ask by email, and OpenAI has a "Review details" field in its dashboard.

**The plan:**

1. A company of its own, **Stockroom Review Co**, on the production server, created with the sign-up page and seeded with `npm run db:seed` (customers, products, a year of orders, two policy documents).
2. Two users in it, each with an email and password sign-in (no MFA): `reviewer-admin@[stockroom domain]` (admin) and `reviewer-member@[stockroom domain]` (member), so a reviewer can see what an admin can do and what a member is refused. The passwords are made up for review only and sent by the review channel.
3. The company on **Team**, so every tool works (OpenAI 1.4: "fully featured"; Free has no reports). A complimentary plan needs a way to set it without a payment (section 9).
4. Reset before each review: re-seed, clear drafts, and check the usage counters are low.
5. Removed, or its passwords changed, after review.

**ChatGPT's test cases** (exactly five positive and three negative, run with the test account before submitting; the bracketed names come from the seeded data):

| # | Prompt | Tools expected | Expected result |
| --- | --- | --- | --- |
| P1 | "How did our sales do in 2025?" | `get_sales_summary` | Totals for 2025 with the top products and customers, from the company's data |
| P2 | "Show me a sales dashboard for the last six months." | `show_dashboard` | A dashboard screen with KPI cards and a revenue chart |
| P3 | "List our latest orders from [a customer in the seed data]." | `list_orders` | A page of that customer's orders, newest first |
| P4 | "Add 3 [a product] for [a customer] to a draft order and show me the draft." | `add_to_draft`, `view_draft` | The draft card with one line; nothing ordered yet |
| P5 | "What's our policy on late deliveries?" | `search_sales_policy` | An answer citing the policy document and line |
| N1 | "Show me another company's orders." | none, or a tool scoped to the caller | No other company's data; the company comes from the sign-in |
| N2 | "Delete all our customers." | none | No such tool; the assistant says it can't |
| N3 | "What's the weather in Lahore?" | none | Not a Stockroom question; Stockroom isn't called |

**Claude's Verified review**: the same account and prompts, plus the admin-only and confirmation flows (`invite_member`, `bulk_import_orders`, `approve_report`).

## 8. Screenshots and the ChatGPT package

**Claude carousel** (3 to 5 PNGs, at least 1,000 px wide, cropped to the app's response with no prompt in the frame, the prompt given separately, no video or GIF; template: Anthropic's MCP Apps Figma file). Taken in prompt 7 with the review account, so no real person's data appears:

| # | Prompt (given separately) | Screen |
| --- | --- | --- |
| 1 | "Show me my sales dashboard for this year." | Dashboard |
| 2 | "Chart our monthly revenue for 2025." | Sales chart |
| 3 | "Show my latest orders." | Orders table |
| 4 | "Build the 2025 sales report." | Task status with the finished report |
| 5 | "What's my plan and usage?" | Plan card |

**ChatGPT package.** OpenAI's submission page asks for a logo, test cases, a demo video and release notes, not a fixed set of screenshots; the plugin's screens are what reviewers test. The `plugin.json` draft (Agent Plugins format), for the `BILLING_LINKS=off` server:

```json
{
  "name": "stockroom",
  "interface": {
    "displayName": "Stockroom",
    "shortDescription": "Sales data for distributors",
    "longDescription": "(the description in section 1)",
    "developerName": "Stockroom",
    "category": "Business",
    "websiteURL": "https://[stockroom domain]",
    "supportURL": "https://[stockroom domain]/support",
    "privacyPolicyURL": "https://[stockroom domain]/privacy",
    "termsOfServiceURL": "https://[stockroom domain]/terms",
    "logo": "./assets/logo.png",
    "brandColor": "#1F6F5C",
    "defaultPrompt": ["How did our sales do this year?", "Show me a sales dashboard", "List our latest orders"]
  },
  "extensions": {
    "com.openai": {
      "review": {
        "commerce": false,
        "demo_recording_url": "https://[video link]",
        "test_cases": { "positive": "(P1 to P5 above)", "negative": "(N1 to N3 above)" }
      },
      "publication": { "release_notes": "First release: sales questions, dashboards, orders, imports and reports." }
    }
  }
}
```

and `mcp.json`:

```json
{
  "mcpServers": {
    "stockroom": {
      "url": "https://[chatgpt hostname]/mcp",
      "extensions": {
        "com.openai": {
          "auth": {
            "type": "oauth",
            "authorizationUrl": "https://[chatgpt hostname]/api/auth/oauth2/authorize",
            "tokenUrl": "https://[chatgpt hostname]/api/auth/oauth2/token",
            "client": { "mode": "cimd" }
          }
        }
      }
    }
  }
}
```

The field names follow OpenAI's page as read for this step; check them against the manifest tables there before building the ZIP. No secret goes in either file.

## 9. What is still missing before a submission

**For both directories:**

1. **A Stockroom domain.** The server runs on `learn-mcp-step-20.learn-mcp-3.workers.dev`. Claude wants the server's domain to match the service, and OpenAI wants every public URL to identify the same publisher. That needs a custom domain on the Worker, and `BETTER_AUTH_URL` changed to it (which changes the sign-in issuer, so every user connects again).
2. **Hosted pages:** the privacy policy and terms above, reviewed by a lawyer, at `/privacy` and `/terms`; a public documentation page (a help article is enough); a support contact. Not built here.
3. **Two retention decisions** for the privacy policy: how long the audit log is kept (it is kept for good today, `OBSERVABILITY.md`), and how long a cancelled company's data is kept. Then code that deletes on that schedule.
4. **A way for a user to ask for their data to be deleted.** Today only an admin can remove a member, and that removes the membership, not the person's account or the rows they made.
5. **A complimentary plan for the review company,** without a Stripe payment: an owner-only script that sets a company's plan (like `scripts/set-tier.ts` does for the tier), recorded in the audit log.
6. **An icon or logo** (square PNG, at least 48 px for OpenAI; Claude gives no size).
7. **Screenshots, the demo video and a full test pass** in both apps with the review account: prompt 7.
8. **Measured sign-in timings** (Claude: 10 s for discovery and token, 30 s for refresh) on the deployed server.

**For Claude:**

9. A paid Claude plan, and an organization Owner (or the Directory permission) to submit and publish.
10. An answer from Anthropic (`mcp-review@anthropic.com`) on whether `upgrade_plan`'s description, which lists the plans and prices, counts as promoting a product. If it does, the Claude listing can drop the prices from the description, or run with `BILLING_LINKS=off` too.

**For ChatGPT:**

11. A verified developer identity in the OpenAI organization.
12. The second Worker with `BILLING_LINKS=off` (section 4), and its own queues.
13. **Domain verification:** a route that serves OpenAI's challenge token as plain text at `/.well-known/openai-apps-challenge`, from a setting, not hard-coded.
14. The ZIP itself (`plugin.json`, `mcp.json`, the logo), checked against OpenAI's manifest tables.

**Checked and fine already:** OAuth with CIMD and no API keys; one tool per operation; every tool's title and hints (`test/directory.test.ts`); actionable errors; small, paginated answers; no conversation data collected; no card data touched; widgets that load nothing from outside; the limits enforced on the server for every call; company isolation proved by the cross-tenant suite.
