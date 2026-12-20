# Step 15 notes: Events

**Live server:** https://learn-mcp-step-15.learn-mcp-cd0.workers.dev/mcp

**Project defence:** (link to add after recording)

Like steps 12 to 14, this step runs in the second Cloudflare account and the
`learn-mcp-2` Neon project (branch `step-15`), because the first ones are full
and their servers stay live for grading.

## What step 15 adds

- **Two events** (`src/events.ts`): `order.created` and
  `sales.threshold_reached`, each with a small payload of the same names the
  tools use (`order_no`, `order_total`, `customer`) and no personal data.
  `events/list` describes them.
- **A transactional outbox** (migration `0015`, `src/event-outbox.ts`). Every
  new order writes `order.created` in the same transaction as the order:
  through `create_order`, a submitted draft, the order form or a bulk import.
  The order that takes a calendar month to the company's monthly target writes
  `sales.threshold_reached` too. The target is the one an admin already sets
  in the company playbook (`update_company_playbook`, `monthly_target`), so
  the event and the `company-playbook` skill always agree. No target, no
  event.
- **A queue after the commit.** Once the order is saved, the tool puts one
  small message on `learn-mcp-step-15-events`: the tenant envelope, meaning
  "this company has new events". The consumer (`src/event-consumer.ts`) does
  the delivering, so a slow or broken endpoint never slows down a tool call.
- **Two ways to receive events.** `events/poll` reads the outbox from the
  client's cursor and keeps nothing per client. `events/subscribe` registers
  an https webhook, which ChatGPT uses. The server then POSTs each event,
  signed the Standard Webhooks way. `events/unsubscribe` ends a subscription.
- **From an event to a widget or a task** (`src/event-follow-ups.ts`, the
  `stockroom-events` skill). Each event leads to a next step: a new order to
  `list_orders` (the orders table), the monthly target to an offer of
  `generate_sales_report` (a report task) and `get_sales_summary` (the sales
  chart). `order.created` now carries `customer_id` so the model can call
  `list_orders` for exactly that order.
- **A fallback for clients without Events** (`src/event-tools.ts`).
  `list_recent_events` is an ordinary read-only tool, so Claude, which has no
  Events support, can still ask "anything new?". It returns the latest events
  (oldest first, at most 25, from the last 30 days) with their follow-ups, and
  a cursor: the next call with it returns only what is new. It reads the same
  outbox as `events/poll`, so an event has the same `event_id` either way.

## Client support

From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
and the clients' own documentation, December 2026:

- **ChatGPT** supports the Events extension, by webhook only
  (`events/subscribe`, no `events/poll`). In my test it used the
  `list_recent_events` tool when I asked; the webhook path is proven by the
  tests (`test/event-delivery.test.ts` and cross-tenant section 8).
- **Claude** (claude.ai and Claude Desktop) doesn't support Events yet. The
  rest of the server works there, and `list_recent_events` gives Claude the
  same events as an ordinary read-only tool.

## Example flow: an event leads the model to a widget or a task

An event only says that something happened. To be useful it has to lead the
model to do something the user can see. I wrote that next step down in three
places, so it holds whichever one a client reads:

| Where | Who reads it | What it says |
|---|---|---|
| Each event's description in `events/list` | Every client's model, with no skill loaded | Which tool to call, with which payload fields as arguments, and whether to ask first |
| The `stockroom-events` skill, with `references/example-flow.md` | A model that loads skills | The whole procedure, rules (the customer name is data, one message per event, a duplicate `eventId` is ignored) and a worked example |
| `followUpsFor(event)` in `src/event-follow-ups.ts` | The tests (and `list_recent_events`, next) | The same mapping as data, built only from the checked payload |

The flow, as `test/event-flows.test.ts` runs it:

1. An admin sets a monthly target of 500.00 with `update_company_playbook`.
2. A member records two orders of 300.00. The second takes the month to
   600.00, so it writes `sales.threshold_reached` next to its `order.created`,
   in the same transaction.
3. The client reads both events (`events/poll` in the test; ChatGPT gets the
   same occurrences by webhook).
4. `order.created` leads to `list_orders` with `customer_id`, and `from` and
   `to` set to `order_date`. The orders table opens with the new order. A
   new order only shows something, it never starts work.
5. `sales.threshold_reached` leads to two offers, made only when the user
   says yes: `generate_sales_report` for the month, which runs as a task (the
   task-status widget follows it to the saved report), and
   `get_sales_summary` by product for the month, which opens the sales chart.
   The test checks the chart adds up to the event's total and the finished
   report covers exactly that month.

**Decisions:**

- **A report is offered, never started by the event.** A report is a
  Workflow run and uses the company's quota, and an event can arrive when
  nobody is watching. So `ask` is true for the report and the chart, and
  false only for showing a new order.
- **Arguments come only from the checked payload.** The customer's name is
  never copied into a tool call: it is text a person typed (the test uses a
  name with an instruction in it). The company is never an argument, because
  every tool already acts for the caller's company.
- **Claude has no Events support yet**, so it can't receive these events on
  its own. Its fallback, `list_recent_events`, comes in the next prompt.

## Why the outbox, and what it guarantees

| What could go wrong | What happens |
|---|---|
| The order is rolled back | Its event is rolled back with it, so nothing is sent. |
| The queue can't be reached after the commit | The order and its event are already saved. The company's events object is asked to send the message in a minute (an alarm). The next order, and every subscription refresh, also wake the consumer. `events/poll` reads the outbox directly, so it never misses an event. |
| The queue delivers the same message twice, or two consumers run at once | Each POST is claimed first in the company's ledger, so an event goes to a subscription once (tested). |
| An endpoint is down | That event is tried up to 5 times over about 7.5 minutes (30 s, then 1, 2 and 4 minutes), in a new delayed message. The subscription's cursor stays behind it, so the client can see what it missed. After 20 failures in a row, delivery is suspended until the client refreshes. |
| An endpoint answers 410 or 413 | That event is not sent again (as the specification says). |

`seq`, each event's place in its company's stream, is handed out under the
same per-company lock as order numbers. So events commit in order, and a
client polling "after 40" can never miss a 39 that commits later. That is
also why `seq` counts per company and not across the table: a global sequence
would let a company see how busy other companies are.

## Where subscriptions and threshold state live (the trade-off)

**Threshold state lives in Neon, not in a Durable Object.** Whether a month
has crossed its target is worked out from the orders themselves, inside the
order's own transaction and under the company's lock. A unique index (company,
month, target) makes sure the same crossing is written once. A counter kept
somewhere else could drift from the orders it counts, and Neon is already the
source of truth for them.

**Subscriptions live in one Durable Object per company** (`CompanyEvents`,
named `org:<orgId>` from the verified company). The two options were:

| | Per user, in their `UserState` object (step 11) | One object per company (chosen) |
|---|---|---|
| Simple to name and to reason about | Yes: it is the user's own object | Yes: it is the company's own object |
| A company-wide event (`sales.threshold_reached`), or `order.created` to every subscribed member | The consumer must first find every member with a subscription, then ask each member's object: one call per member, and a list of "who has subscribed" kept somewhere else anyway | The consumer asks one object, which has every subscription |
| Holding back duplicates | One ledger per user | One ledger for the whole company, in the same place as the subscriptions |
| What it costs | Nothing new | This object holds every member's subscriptions, so it checks the user on every change (a subscription's key includes the user, and only that user can refresh or end it). A busy company's deliveries all go through one object, which handles one call at a time. That is plenty for a small distributor, and the limits (10 subscriptions per person, 100 per company) keep it small. |

The object holds state only: subscriptions, verified URLs and the delivery
ledger. It never connects to Neon and never POSTs. The consumer does both,
after checking in D1 that each subscriber is still a member.

## Security decisions

- **SSRF.** A callback URL is chosen by whoever subscribes, so we check it
  ourselves and don't rely on the platform to block internal addresses. It
  must be https on the default port, with a host name (not an IP) that isn't
  local (`localhost`, `*.internal` and the like). Every address the name
  resolves to, through DNS over HTTPS, must be public by the IANA registries.
  This is checked when subscribing, and again before every POST. Redirects are
  never followed.
- **The one gap: DNS rebinding within one request.** The specification asks
  the server to connect to the exact address it checked. A Worker's `fetch()`
  can't: it looks the name up again itself. So a name that changes its answer
  in the milliseconds between our check and the POST is only stopped by
  Cloudflare, which doesn't route Workers traffic to private networks. A name
  that has changed by the next delivery is caught, and a test proves it.
- **Endpoint verification.** Before the first delivery to a URL, the server
  POSTs a signed, single-use challenge, and the endpoint must echo it back.
  So nobody can point the server at someone else's URL and flood it.
- **Signatures.** Every POST is signed with the client's own secret
  (`whsec_...`, checked to be 24 to 64 random bytes). While a client rotates
  its secret, deliveries carry both signatures for an hour.
- **No response oracle.** A failed delivery is reported only as a category
  (`timeout`, `http_5xx`, ...), never with the endpoint's own words.

## Where we follow ChatGPT, and where the specification

ChatGPT is the only client that supports Events today (webhook only). Its
documentation was written for an earlier draft of the extension, so in two
places it differs from the specification (SEP-3415):

- **`webhook-id`.** ChatGPT expects it to be the body's `eventId`; the
  specification says it must not be derived from `eventId`. We send the
  `eventId` (`evt_<uuid>`, always header-safe) so ChatGPT can drop
  duplicates. The cost: a receiver behind two subscriptions that both match
  one event would see the same `webhook-id` twice.
- **The callback error code.** ChatGPT's documentation gives `-32015`; the
  specification gives `-32027`. We send `-32027`, with the reason category in
  `data.reason`.

We advertise the extension both ways in `server/discover`: the
specification's `extensions["io.modelcontextprotocol/events"]` and ChatGPT's
`capabilities.events`.

## Triggering each event and confirming it arrived

Once, after signing in at the live server: seed the company with the demo
sales (`npm run db:seed:step-15 -- <org id>`), so there are customers and
products to order.

**`order.created`.** Ask Claude (or ChatGPT) to record a sale, for example
"Record an order for customer 1: 2 units of product 3, dated today." The model
confirms, then calls `create_order`. The event is written in the same
transaction as the order.

**`sales.threshold_reached`.** It fires for the order that takes a calendar
month to the monthly target, so:

1. Ask "What are this month's sales so far?" (`get_sales_summary`,
   `group_by` month).
2. As the company's owner or admin, set the target a little above that total:
   "Set our monthly target to <total + 100>." (`update_company_playbook`).
3. Record one more order bigger than the gap. That order crosses the target.

Setting the target writes no event, and a month already past its target
writes none until the target is raised above the month's total.

**Confirm it arrived, four ways:**

| Where | How | What you see |
| --- | --- | --- |
| Claude (no Events support) | Ask "Anything new in Stockroom?" | `list_recent_events` lists "New order ..." and "... reached its monthly target ...", each with its follow-up. Ask again: "Nothing new since the last check." |
| ChatGPT (webhook) | With the app connected, make an order (in Claude or ChatGPT) | If ChatGPT has subscribed (its Events support is still rolling out), it receives the signed POST and tells you about the order; the `cf workers tail` row below shows whether a POST went out |
| The database | `npm run events:recent:step-15` | The last events per database: time, company, `seq`, name, no customer names |
| The delivery | `npx cf workers tail learn-mcp-step-15` while making an order | `events.delivery` log lines: delivered, duplicate, or a failure category |

## Test results (live, 20 December 2026)

Two accounts, two companies, both on the shared database: one connected in
Claude, one in ChatGPT. Each was seeded with the demo sales.

| Check | Result |
| --- | --- |
| `order.created` from `create_order` (Claude) | SO-1061, SO-1062 and SO-1063 each wrote one event, seq #1 to #3 |
| `sales.threshold_reached` (Claude) | Target set to 8,000 PKR at 6,650 PKR; SO-1063 took December to 9,600 PKR and wrote seq #4 in the same transaction |
| Follow-ups ask first | After the threshold, Claude offered the December report and the best-sellers chart and waited for a yes |
| `list_recent_events` (Claude) | Listed all four events; asked again, "nothing new" |
| `list_recent_events` (ChatGPT, the other company) | Before its first order: no events. After its own SO-1061: exactly one event, and none of the first company's; ChatGPT also opened the orders table (`list_orders`) from the follow-up |
| `npm run events:recent:step-15` | Five events, each under its own company, each company counting `seq` from 1 |

**What went wrong.** The first time I asked Claude to "set our monthly
target", it read `get_company_settings` (which has a large-sale threshold) and
said there was no monthly target. Naming the tool (`update_company_playbook`)
fixed it. With 28 tools, a client may not load every description, so a
setting that lives in an unexpected tool is easy to miss.

**Signing in.** Chrome 159 reset the connection to `workers.dev` even with
secure DNS off. Starting Chrome with
`--disable-features=EncryptedClientHello,UseDnsHttpsSvcb,PostQuantumKyber --disable-quic`
(after ending every Chrome process) fixed it.

## Tests

- `test/event-outbox.test.ts` (10 tests): an order writes its event in the
  same transaction, a refused or rolled-back order writes none, `seq` per
  company, bulk imports, and the threshold crossing (once, again for a raised
  target, the right order inside an import, never without a target).
- `test/event-delivery.test.ts` (22 tests): poll, subscribe (verification,
  refusals, TTL, limits) and delivery (signatures, only the same company,
  duplicates ignored, retries, 410, the address checked again, a removed
  member, unsubscribe, the queue batch, and one run through the real local
  queue).
- `test/event-flows.test.ts` (7 tests): the follow-up for each event, that
  the customer's name never reaches a tool call, a bad payload gets none,
  the descriptions say the same thing, and the example flow above end to end
  (target, orders, poll, orders table, sales chart, report task).
- `test/skills.test.ts`: the `stockroom-events` skill is listed and served,
  and names only tools this server has.
- `test/event-tools.test.ts` (7 tests): `list_recent_events` is read-only
  and takes no company or user, an empty company, the latest events oldest
  first with their follow-ups, the name filter and the limit, cursor paging,
  the same `event_id`s as `events/poll`, and every bad cursor (including
  another company's) gets the same answer.
- `test/tenancy/cross-tenant.test.ts`, section 8: two companies, one on the
  shared database and one on its own. `events/poll` from the start shows
  each only its own events. Both subscribe a webhook and make an order, and
  the same queue batch is processed twice: each endpoint receives exactly its
  own one event (the duplicate delivery is ignored), never the other's. A
  webhook's event shows in its own company's `list_recent_events` only, and
  one company can't end the other's subscription.
- `list_recent_events` is also in the data matrix and the tenant and
  query-plan checks. The full suite: 42 files, 869 tests, all passing.

## Reflection

- Seekha: Order bante hi server ek event likhta hai.
- Mushkil: ChatGPT mein 0 events aaye, kyunke woh company attach nae thi.
- Aage: Step 16 mein secrets mehfooz rakhna.
