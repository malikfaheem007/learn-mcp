# Step 15 notes: Events

**Live server:** not deployed yet (prompt 6).

Like steps 12 to 14, this step runs in the second Cloudflare account and the
`learn-mcp-2` Neon project (branch `step-15`), because the first ones are full
and their servers stay live for grading.

## What step 15 adds (so far)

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
