# Step 11 notes: Durable Objects

**Live server:** https://learn-mcp-step-11.mcp-bootcamp-4821.workers.dev/mcp

## What step 11 adds

- **`UserState`**, a SQLite-backed Durable Object, one for each signed-in user in each company, named `org:<orgId>:user:<userId>` from the verified token (`src/user-state.ts`). The `/mcp` handler stays stateless (`createMcpHandler`, a new MCP server per request); only this object keeps state between calls.
- **A draft order** built over several messages: `add_to_draft`, `view_draft`, `clear_draft` and `submit_draft`. The draft holds IDs only. `submit_draft` turns it into an order through the same `createOrder` as `create_order`, and clears it only after the order is saved.
- **An exact rate limit**: at most 20 write-tool calls per user per company in any 60 seconds, checked first in every write tool.
- **An alarm** that clears a draft untouched for 24 hours, then deletes the object's storage when nothing is left.

## How a Durable Object behaves

- **Naming.** `env.USER_STATE.getByName(name)` always reaches the one object with that name, from any copy of the Worker anywhere. The name is built only from the tenant context, so it is the access check: nobody can choose someone else's name.
- **Storage.** Each object has its own private SQLite database (`draft`, `draft_lines`, `write_calls`). What is in memory (class fields) can be lost at any time; what is in storage stays.
- **Consistency.** One name, one object, one thing at a time. SQL statements with no `await` between them run as one step, so 25 calls at the same moment get exactly 20 slots (`test/rate-limit.test.ts` sends them with `Promise.all`), and two submits of one draft make one order (`test/drafts.test.ts`).
- **When no requests arrive.** After a short idle time Cloudflare takes the object out of memory, and an object that isn't running isn't billed for duration. Its storage and its alarm stay. The next request, or the alarm, starts it again: the constructor runs, and everything is read back from storage (`test/alarm.test.ts` evicts an object and checks).
- **Alarms.** Each object has one alarm, and setting a new one replaces the old one. Every draft change moves it to 24 hours later. `alarm()` runs even if no request ever comes, is safe to run twice (Cloudflare retries a failed alarm), and ends with `deleteAll()` when nothing is left, so a user who has gone away leaves no storage behind.

## Where to see it in the Cloudflare dashboard

**Compute → Durable Objects → `UserState`** (not under **Storage & databases**, which lists R2, Hyperdrive, KV and D1). The **Metrics** tab, after the client tests on 2026-12-13, showed 607 requests, 0 errors, about 11,000 storage operations, a request wall time of 25.71 ms and 1.86 GB-seconds of billable duration. **Data Studio** opens one object's own SQLite tables, and the Worker's **Bindings** tab shows `USER_STATE` → `UserState`.

## Companies used for testing

Step 11 has its own new D1, so both users signed up again on 2026-12-13.

| | User A | User B |
|---|---|---|
| Signed up through | Claude | ChatGPT |
| Personal company | "Malik Faheem's company" (`oTxv…`) | "faheem's company" (`roEr…`) |
| Role there | admin | admin |
| Tier | shared (`HYPERDRIVE`, Neon branch `step-11`) | dedicated (`HYPERDRIVE_RETAIL`, project `stockroom-tenant-retail`, branch `step-11`) |
| Seeded with | `npm run db:seed:step-11 -- <A's org id>` | `npm run tenant:tier:step-11 -- <B's org id> dedicated RETAIL`, then `npm run db:seed:step-11 -- <B's org id> --database RETAIL` |
| Data | 8 customers, 11 products, 60 orders, 131 order lines | the same sample, in B's own database |
| Policies | `npm run embed:step-11 -- <A's org id> --policies wholesale`: 16 rules and 11 product descriptions, bge-m3 | `npm run embed:step-11 -- <B's org id> --policies retail`: 15 rules and 11 product descriptions, bge-m3 |

## Client tests (2026-12-13)

Each test in a new chat, with only the Stockroom Step 11 connector switched on. Screenshots: `claude.png` and `chatgpt.png` (draft built over several messages and submitted), `claude-rate-limit.png` and `chatgpt-rate-limit.png` (the rate-limit error), and `claude-no-limit.png` (one Claude chat making 40 calls without reaching the limit).

| Test | Claude (user A, PKR) | ChatGPT (user B, AED) |
|---|---|---|
| Settings | Saved straight away from the one message. | Showed its own "Confirm and save" card first, then saved. |
| Draft over seven messages (start for Quetta Grocers, add 10 basmati, add 2 cooking oil, make the rice 12, show, submit, list orders) | Each message changed the same draft; total 28,100. On "Submit it" it called `view_draft` and asked for a clear go-ahead, twice, until the answer named the draft: then `submit_draft` made **SO-1061** and cleared the draft. | Same draft, drawn as its own cards. **SO-1061**, AED 28,100, "Draft cleared successfully"; `list_orders` then showed 61 orders. |
| Rate limit, one chat | 40, then 80 `add_to_draft` calls all succeeded: no limit hit (see below). | 20 succeeded; the 21st returned the error word for word, "Wait 11 seconds"; the draft stayed at 20. |
| Rate limit, three Claude chats at once (same user) | 7 + 7 + 6 = **20** calls succeeded across the three chats; the next call in each was refused ("Wait 8 / 10 seconds"), and the refused call changed nothing. | |

### Differences found

- **Claude's "parallel" calls reach the server one at a time.** The live log (`wrangler tail`, time and tool name only) for the 80-call run: 512 seconds, 4 to 13 seconds between calls (median 6), at most **11** calls in any 60 seconds, so a limit of 20 per minute is never reached. Claude said it sent "8 parallel batches of 10", but they arrived in turn. Two chats at once reached at most 19 in a minute; three chats passed 20. ChatGPT's calls came fast enough to hit the limit from one chat.
- **The limit is per user, not per chat or connection.** The three Claude chats each made only 6 or 7 calls, yet all three were refused at a total of exactly 20, because every call reached the same object, `org:<A>:user:<A>`. Claude worked this out from the error ("the other 13 probably came from edits to your account somewhere else").
- **A draft follows the user, not the chat.** "Yes, submit it", typed in a new chat, found the draft started in another: "There's a draft order in Stockroom, but we haven't gone over it in this chat". The state is in the user's Durable Object, not in the conversation.
- **Claude won't submit without a go-ahead it can match.** "Submit it" and a later "Yes, submit it" in another chat both got a question back; `submit_draft` ran only after "Yes, submit the Quetta Grocers draft for 28,100", as its description asks.
- **Claude sometimes left the currency off** ("28,100.00"), and added "PKR" once `view_draft` had run. ChatGPT showed AED on every amount.
- **The unit test proves what the clients can't.** `test/rate-limit.test.ts` sends 25 calls with `Promise.all`, truly at the same moment, and exactly 20 get a slot.

## Reflection

- **What I learned:** Order Cloudflare par, mere apne Durable Object (dabbe) mein save tha, is liye nayi chat kholi to bhi order mil gaya.
- **What was hard, and how I got past it:** Claude mein rate limit nahi lag rahi thi. 3 chats ek saath chalayin to lag gayi.
- **What I will learn next on my own:** Aage main step-12-queues seekhunga.
