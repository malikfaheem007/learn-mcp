# Step 09 notes: generative UI with MCP Apps

Live MCP URL: `https://learn-mcp-step-09.mcp-bootcamp-4821.workers.dev/mcp`

## Deployed

- **Worker:** `learn-mcp-step-09`, first deployed on 2026-12-12 with a new random `BETTER_AUTH_SECRET`. The secret went through `wrangler deploy --secrets-file` from a temporary file that was deleted straight after, and was never printed. `npm run deploy` builds the widgets first, so a deploy never ships stale screens.
- **Widgets:** order-form 456 KB, orders-table 451 KB, sales-chart 453 KB (each one self-contained HTML, mostly React and zod). Worker upload: 5.38 MB, 1.10 MB gzip, startup 204 ms.
- **Bindings:**

  | Binding | What it is |
  |---|---|
  | `DB` | D1 `learn-mcp-step-09-auth` (sign-in only), auth migration applied |
  | `HYPERDRIVE` | The shared database: Neon branch `step-09` |
  | `HYPERDRIVE_RETAIL` | The dedicated database: Neon project `stockroom-tenant-retail`, branch `step-09` |
  | `CACHE` | KV, holding company settings |
  | `AI` | Workers AI, for `@cf/baai/bge-m3` (`EMBEDDINGS = "workers-ai"`) |

- **Hyperdrive:** both configs have query caching **disabled** (checked with `wrangler hyperdrive get`).
- **Smoke test:**
  - `/mcp` without a token gives `401`, with `resource_metadata` pointing at this Worker.
  - The protected-resource metadata, the auth server metadata (under `/api/auth`), `/sign-in`, `/select-company` and `/invitations` each give `200`.

## Which screen for which question

The model picks a screen only from what `tools/list` tells it: each tool's title and description. So in this step I rewrote them, with three rules:

- **Each screen tool begins by naming its screen.** `list_orders` "Shows your company's individual orders as an interactive table", `get_sales_summary` "Shows your company's sales totals as a bar chart" and `open_order_form` "Shows an order form". Their titles say the same: "Show orders (table)", "Sales chart", "Order form (fill in an order)".
- **Each one says when to use the other.** The table says it is not for totals and points at the chart. The chart says it sums orders and points at the table for individual orders. The form says never to call `create_order` for an order the user is filling in.
- **The text-only tools say they show no screen.** `create_order` ("Create an order (no screen)") is only for an order the user has given in full in the chat, and sends anything else to the form. `answer_business_question` sends "show me", "chart", "trend" and "top 10" requests to the chart.

`test/widgets.test.ts` pins these words: each screen tool links its own `ui://` resource, each screen is linked to exactly one tool, and the text-only tools have no screen. The test can't show which tool a model picks, though. Only asking in Claude and ChatGPT shows that, so these are the prompts to try in a new chat, one per chat, after the deploy in prompt 7.

| # | Prompt | Should call | Should show | What happened (Claude / ChatGPT) |
|---|---|---|---|---|
| 1 | Show me our orders from last month. | `list_orders` (from, to) | Orders table | Claude: `list_orders`, table (6 of 6, Nov 2026). ChatGPT: the same table, then the rows again in text |
| 2 | What has Quetta Grocers ordered from us? | `get_sales_summary` (customer) to find the ID, then `list_orders` (customer_id) | Orders table | |
| 3 | How did our sales go this year, month by month? | `get_sales_summary` (month) | Sales chart, a trend | ChatGPT: chart, Jan to Nov 2026 (Dec 0), with an inner scrollbar (fixed, see below); then its own month table in text |
| 4 | Chart our ten best-selling products. | `get_sales_summary` (product) | Sales chart, a ranking | ChatGPT: chart, Basmati rice first, same scrollbar; then a second bar chart and a table of its own in text. Claude: chart, Basmati rice first, no scrollbar, a short summary under it |
| 5 | I want to place an order. | `open_order_form` | Order form, empty | Claude and ChatGPT: `open_order_form`, the form with 8 customers and 11 products; nothing created until Create order was pressed |
| 6 | New order for Lahore Mart, let me fill it in. | `open_order_form` (customer_id) | Order form, customer chosen | |
| 7 | Record an order for Lahore Mart dated today: 10 Mango juice 1L and 5 Dishwashing liquid 1L. | `create_order`, after confirming | No screen | |
| 8 | Which products went up in price this year? | `answer_business_question` (price changes) | No screen | |
| 9 | What is our policy on discounts for new customers? | `search_sales_policy` | No screen | |

Prompts 1 to 6 should each give one of the three screens; 7 to 9 should give none. Prompt 2 checks a two-step choice: the chart tool first, only to find the customer's ID. Prompts 6 and 7 name the same customer, and only the words differ ("let me fill it in" against a complete order), so they check the line between the form and `create_order`. Any prompt that picks the wrong tool, or shows the wrong screen, goes in the last column with the client's name.

## Setting up the two test companies

Step 9 has its own new D1, so both users signed up again on 2026-12-12.

| | User A | User B |
|---|---|---|
| Signed up through | Claude | ChatGPT |
| Personal company | "Malik Faheem's company" (`m7PH…`) | "faheem's company" (`RG6C…`) |
| Role there | admin | admin |
| Tier | shared (`HYPERDRIVE`, Neon branch `step-09`) | dedicated (`HYPERDRIVE_RETAIL`, project `stockroom-tenant-retail`, branch `step-09`) |
| Seeded with | `npm run db:seed:step-09 -- <A's org id>` | `npm run tenant:tier:step-09 -- <B's org id> dedicated RETAIL`, then `npm run db:seed:step-09 -- <B's org id> --database RETAIL` |
| Data | 8 customers, 11 products, 60 orders, 131 order lines | the same sample, in B's own database |
| Policies | `npm run embed:step-09 -- <A's org id> --policies wholesale`: 16 rules and 11 product descriptions, bge-m3 | `npm run embed:step-09 -- <B's org id> --policies retail`: 15 rules and 11 product descriptions, bge-m3 |

The first "list my companies" in ChatGPT was answered by the **Stockroom Step 08** connector, which was still switched on. Before testing, switch off every Stockroom connector except Step 09 in each chat.

## Cross-client test checklist

Connect `https://learn-mcp-step-09.mcp-bootcamp-4821.workers.dev/mcp` as a custom connector in Claude (it then shows in Claude on the web and in Claude Desktop, signed in to the same account) and in ChatGPT Plugins. Switch on only the Stockroom Step 09 connector in each chat. Start a new chat for each test, and tick a box only after seeing it yourself.

**Claude Desktop was not tested:** it isn't installed on this machine, so its column is left empty. Claude on the web and ChatGPT were tested.

If a client still shows an old screen after a redeploy, disconnect and reconnect the connector (or refresh its actions in ChatGPT): hosts may keep a copy of a `ui://` resource.

### 1. Rendering

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| "Show me our orders from last month." opens the **orders table** inside the chat, not only text | [x] | [ ] | [x] |
| The table shows order no, date, customer (city), lines, units and total, and "Showing N of M orders" | [x] | [ ] | [x] |
| "How did our sales go this year, month by month?" opens the **sales chart**: month columns, oldest first, and a totals strip | [ ] | [ ] | [x] |
| "Chart our ten best-selling products." gives ranking rows, biggest first | [x] | [ ] | [x] |
| "I want to place an order." opens the **order form** with your customers and products | [x] | [ ] | [x] |
| The screen's height fits its content: no inner scrollbar, nothing cut off, and it grows when the form gets a line or the table gets a page | [ ] | [ ] | [ ] |
| Prompts 7 to 9 in the table above show **no** screen, only a text answer | [ ] | [ ] | [ ] |
| The tool call's details still show the text reply (the fallback for a client without screens) | [ ] | [ ] | [ ] |

### 2. Theming

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| In light mode the screen uses the client's own font and colours, and doesn't look like a separate web page | [x] | [ ] | [x] |
| Switch the client to dark mode (Claude: Settings, Appearance; ChatGPT: Settings, Theme): text, borders, bars and inputs stay readable | [x] | [ ] | [ ] |
| Switch the theme with a screen already open: it follows without a reload | [ ] | [ ] | [ ] |
| Select menus, the date picker and buttons in the form are readable in dark mode | [ ] | [ ] | [ ] |

### 3. Tool callbacks (the screen calls the server through the client)

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| Orders table, **Load more**: older orders are added below, with the same filters, and the count updates | [ ] | [ ] | [ ] |
| Load more disappears when there are no more orders | [x] | [ ] | [x] |
| Order form: pick a customer, two products and quantities, press **Create order**: the button says "Creating the order…" and can't be pressed twice | [ ] | [ ] | [ ] |
| The form then shows the new order number and its lines, with prices from the server | [x] | [ ] | [x] |
| Next, ask in the chat "what order did I just create?": the model knows the number without you typing it (`updateModelContext`) | [x] | [ ] | [x] |
| "Show me today's orders" lists that order **once** | [x] | [ ] | [x] |
| "New order for Lahore Mart, let me fill it in." opens the form with Lahore Mart already chosen | [ ] | [ ] | [ ] |
| Did the client ask you to approve the screen's call to `create_order`? Write down what it showed | | | No: with the plugin's default permission ("Allow low-risk tools"), the screen's `create_order` ran without asking. The user pressing Create order was the only confirmation |

### 4. Error and empty states

| Check | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| "Show me our orders from 2020." shows "No orders match." in the table | [x] | [ ] | [ ] |
| In the form, a future date, the same product on two lines, or quantity 0 shows a clear message above the button, and nothing is created | [x] | [ ] | [ ] |
| "List orders with cursor abc." gives the server's message (the cursor isn't one list_orders gave out) in the screen or the text, not a blank screen | [ ] | [ ] | [ ] |
| Turn the network off, press Load more: "The next page couldn't be loaded…" appears, and Load more works again once the network is back | [ ] | [ ] | [ ] |
| Turn the network off, press Create order: the form warns that the order may not have been sent and says to check today's orders before trying again | [ ] | [ ] | [ ] |

### 5. Tenant isolation

| Check | Claude (user A, shared) | ChatGPT (user B, dedicated) |
|---|---|---|
| The table, chart and form list only your own company's orders, customers and products | [x] | [x] |
| An order created in A's form doesn't appear for B, and the reverse | [x] | [x] |

### Differences between the clients

Write down anything that behaved differently: where the screen appears (inline or in a panel), how tall it can grow, how theme changes arrive, whether a screen's write needs your approval, how errors are shown, and whether Claude web and Desktop differ at all.

| What | Claude web | Claude Desktop | ChatGPT |
|---|---|---|---|
| How the screen appears | In a card headed "Stockroom Step 09 · list_orders", with an **Unverified** badge (a custom connector) and buttons to expand it, report it and view its source | | Inline under "Opened Show orders (table)", with an expand icon; no card frame or badge |
| Dates in the form | The date picker stops at today (`max`), so a future date can't be picked; the "can't be in the future" check only catches a typed date. Sugar 1kg on two lines gave "Sugar 1kg is on more than one line…" and created nothing | | |
| Dark mode | Chart readable: dark background, light text, light grey bars on a dark track | | |
| Bar colour | Dark grey (Claude's own accent) | | Green (ChatGPT's own accent) |
| Keeping a copy of the screen | Took the new chart straight after the redeploy | | Kept showing the **old** chart after the redeploy (the scrollbar fix didn't show), even in a new chat: ChatGPT seems to keep the screen it got when the plugin was added. Still open: re-adding the plugin should fetch the fixed chart |
| "What order did I just create?" | Read the screen first ("Check the app on screen"), then called `list_orders` for today to confirm: SO-1061, the only order today | | Answered at once from the screen's note (`updateModelContext`), with no tool call: SO-1061 |
| The model's text under the form | Written when the form opened ("Nothing is saved until you press it"); still true in spirit after the order | | Written when the form opened: "**No order has been created yet**", which stayed under the screen after the screen showed SO-1061. The text isn't updated when the screen changes |
| Approval for the screen's write | | | None asked: the screen's `create_order` call ran straight away under the default "Allow low-risk tools" permission |
| What the model writes after the screen | A short summary under the table (6 orders, about 180,890, who ordered most) and an offer to chart the sales | | Its own copy of the **whole table** again in text, plus totals, under the screen: the same rows twice |
| Connecting | | | The first plugin got stuck: Connect only spun, and the Worker's live log (`wrangler tail`) showed **no request at all** from ChatGPT, so the fault was on ChatGPT's side. Adding the same URL again as a new plugin ("Stockroom Step 09 v2", because the old name was still taken) worked at once: discovery, `oauth2/authorize` 302, `oauth2/token` 200, then `POST /mcp` 200. |
| Picking the connector | | | With several Stockroom plugins installed (Steps 01 to 09, all with the same tool names), a plain "list my companies" was answered by Step 08. Naming the plugin in the message (`@Stockroom Step 09 v2 …`) picks the right one. |
| | | | |

## A bug ChatGPT showed, and the fix

In ChatGPT the sales chart had a scrollbar inside its frame, for both the month and the product chart, though the orders table didn't. The chart keeps the same figures in a table for screen readers, hidden with a "visually hidden" class (1px high, `overflow: hidden`). But that class was on the `<table>` itself, and a table ignores `height` and `overflow`: it kept its full height. So the page was taller than what the screen sized itself to, and the frame scrolled.

The fix, in `widgets/sales-chart/main.tsx` and `sales-chart.css`: the class now sits on a `<div>` around the table, which does keep to 1px. Redeployed on 2026-12-12. Claude, which first opened the chart after the redeploy, shows it with no scrollbar.

## An order from the form, in both clients

| | Claude, user A (shared) | ChatGPT, user B (dedicated) |
|---|---|---|
| Order | SO-1061, Lahore Mart, 2026-12-12: 10 × Mango juice 1L at 330.00, 5 × Sugar 1kg at 155.00, total 4,075.00 | The same order, also numbered SO-1061 |
| Why the same number | Each company's database numbers its own orders; both started from the same sample, whose last order is SO-1060 | B's orders live in B's own database, so its numbering is separate |
| Recorded once | `list_orders` for today: 1 of 1 | `list_orders` for today: 1 of 1 |
| More test orders | SO-1062 (dated 2026-12-11: the date picker stops at today, so a past date was the nearest to "tomorrow"; up to 30 days back is allowed) and SO-1063 (two different products), both created as the user asked | |
| In the database (owner, read-only check) | Shared database: one order today, SO-1061, org `m7PH…` | Retail database: one order today, SO-1061, org `RG6C…` |

Screenshots:
- Claude, user A (dark mode): the orders table after an order from the form, [claude.png](claude.png).
- ChatGPT, user B: the orders table for today, [chatgpt.png](chatgpt.png).

## Reflection

- **What I learned:** I learned how a tool shows a ui:// widget in chat
- **What was hard, and how I got past it:** ChatGPT plugin connect hone mein atak gaya, dobara add kiya
- **What I will learn next on my own:** Claude Desktop install karke test karunga
