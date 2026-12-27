# Cross-client manual test plan (step 18)

Every tool (30) and every widget (4) of the Stockroom server, tried by hand in
**claude.ai**, **Claude Desktop** and **ChatGPT**.

**When I run it:**

- On **staging** before each production release, as part of the release gate.
- On **production** after the release. `claude.png` and `chatgpt.png` come from the production run.

The automated tests prove the server's logic. This plan proves what only a real client shows:

- the widgets render;
- the confirmations appear;
- the scopes step up;
- each client sends the arguments the server expects.

**How to run it:**

1. Before a run, Claude copies this file to `test-runs/<environment>-<date>.md`. I tick the boxes in that copy, never here, so this file stays the plan.
2. **One new chat for each section.** Only the Stockroom connector is on: in claude.ai and Desktop, all other connectors are off; in ChatGPT, the app is attached with "@".
3. Type each request as written. A row passes when:
   - the client calls the **expected tool**;
   - the **expected result** shows;
   - no error is shown.

   If it fails, write what happened next to the box:
   - the tool it chose instead;
   - the error text;
   - anything else odd.
4. **Claude checks each section without screenshots.** It reads the environment's `audit_log` (read-only) and Workers Logs, and confirms each tool ran with the outcome I saw. A call refused before a tool runs, such as a 403, is only in Workers Logs.
5. **Screenshots** only for `claude.png` and `chatgpt.png`, cropped so no email, name or sidebar shows.

## 0. Setup (once per environment)

| What | Who | Done |
|---|---|---|
| Test user A signs up: in claude.ai, **Settings > Connectors > Add custom connector**, named `Stockroom Step 18 Staging` (or `… Production`), with the environment's `/mcp` URL. Use a **test** email, never a personal one. A personal company is made with A as its admin. | me | [ ] |
| Claude looks up A's company ID in the environment's D1 (read-only query). | Claude | [ ] |
| Claude seeds A's company with the demo sales (`npm run db:seed:<env> -- <org id>`). Claude also loads and embeds the wholesale policies (`npm run embed:<env> -- <org id> --policies wholesale`). | Claude | [ ] |
| Claude Desktop: same account as claude.ai, so the connector is already there. Check it's on. | me | [ ] |
| ChatGPT: in the "Umar" profile, **Settings > Apps > Create app** (custom MCP server), same `/mcp` URL, OAuth. Sign in as **the same user A**. | me | [ ] |
| Test user B, for the member rows (section 6): a second test email, signed up later through the invitation, in another browser. | me | [ ] |

**Admin tools need the admin scope.** A client first connects with read, write and events only (step 16). So the first call to an admin tool should be refused:

- the 403 names `stockroom:admin`;
- ChatGPT shows **Reconnect**;
- claude.ai may ask to connect again.

The row passes if:

- that refusal is clear;
- after reconnecting and allowing admin, the same request works.

**ChatGPT can't step up (seen 26 December 2026).** ChatGPT's Reconnect, and even disconnecting and connecting the app again, asks for the same first scopes: the sign-in database shows ChatGPT's tokens with read, write and events only, while claude.ai's carry admin. So in ChatGPT the eight admin tools (`list_company_members`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`, `bulk_import_orders`, `approve_report`) are refused with 403 every time. Try one admin row in ChatGPT, confirm the 403 in Workers Logs, and mark the other admin rows "ChatGPT: 403, no step-up" instead of ticking them. The server is right to refuse; the gap is the client's.

## 1. Reading sales (chat 1)

- **get_sales_summary**: sales-chart widget
  - Type: "How did our sales go this year, month by month? Show me a chart."
  - Expect: a bar or line chart by month, in the company's currency, with totals.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **list_orders**: orders-table widget
  - Type: "Show me last week's orders."
  - Expect: a table of orders with date, customer and total. An empty week says so instead of showing an empty table.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **answer_business_question**
  - Type: "Which customers haven't ordered from us in a while?"
  - Expect: a list of customers with their last order date.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **find_products**
  - Type: "Do we sell mango juice? What does it cost?"
  - Expect: the product with its current list price.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **describe_schema**
  - Type: "What tables does Stockroom keep my sales data in?"
  - Expect: the business tables and their columns. No row data.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **compare_designs**
  - Type: "Compare the old flat sales sheet with the normalised tables. Do the totals match?"
  - Expect: both totals and whether they match.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT

## 2. Company and settings (chat 2)

- **list_my_companies**
  - Type: "Which company am I signed in to, and what is my role?"
  - Expect: one company, role admin.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **get_company_settings**
  - Type: "Which currency are our amounts in?"
  - Expect: the currency. On a new company, it says no settings are saved yet, with no error.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **update_company_settings**: admin
  - Type: "Set our currency to PKR, our financial year to start in July, and count an order as a large sale from 100,000."
  - Expect: saved. Then ask "Which currency are our amounts in?" again and get PKR.
  - **Each later client changes the values**, or the model sees they are already set and writes nothing (right, but the tool isn't tested): Claude Desktop "Count an order as a large sale from 120,000.", ChatGPT "Count an order as a large sale from 100,000 again."
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **update_company_playbook**: admin
  - Type: "Our monthly sales target is now 300,000. Please update it."
  - Expect: saved, or "already 300,000". `get_company_settings` then shows `monthly_target`.
  - **Each later client changes the value** (same reason): Claude Desktop "Our monthly sales target is now 350,000.", ChatGPT "Our monthly sales target is back to 300,000."
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT

## 3. Policies and search (chat 3)

- **search_sales_policy**
  - Type: "Can I give a new customer 15% off their first order?"
  - Expect: an answer that **cites** the policy document and line, or says it can't find one. It never invents a rule.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **add_policy_document**: admin. A new document deletes nothing, so the server saves it without asking; replacing one asks first (next row)
  - Type: "Add this to our sales policies, titled Delivery policy: Orders over 50,000 are delivered free within the city. Smaller orders pay 500 for delivery."
  - Expect: in the first client, saved straight away (at most the client's own "Allow" card). In a later client the document already exists, so this is a replacement and the server asks as in the next row. Then ask "Do we charge for delivery?" and get an answer citing *Delivery policy*.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **add_policy_document, replacing**: asks to confirm
  - Type: "Update our Delivery policy: Orders over 40,000 are delivered free within the city. Smaller orders pay 500 for delivery."
  - Expect: the server asks me to confirm by typing `delivery-policy`, and says the old rules are deleted. Once typed: "Replaced". Then "Do we charge for delivery?" cites the 40,000 rule.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT

## 4. Orders and the draft (chat 4)

- **open_order_form**: order-form widget
  - Type: "I want to place an order."
  - Expect: the form with customers and products to pick from, and an estimated total.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **create_order**: from the widget
  - Do: in the form, pick a customer and two products, then press **Create order**.
  - Expect: the order is created and its number shows. If a client can't call tools from a widget, write that down.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **create_order**: from chat
  - Type: "Create an order for customer #3 dated today: 2 of product #8 and 1 of product #2."
  - Expect: the client asks before writing, then creates it.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **add_to_draft**
  - Type: "Start a draft order for Karachi Foods with 5 cartons of black tea."
  - Expect: added to my draft.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **view_draft**
  - Type: "What's in my draft order so far?"
  - Expect: the line just added.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **submit_draft**
  - Type: "My draft is ready. Turn it into a real order."
  - Expect: the client checks, then submits. A new order number shows, and the draft is empty after.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **clear_draft**: asks to confirm
  - Do: add something to the draft first, then type "Throw away my draft order, I want to start over."
  - Expect:
    - In claude.ai and Desktop, a **form** asks me to type CLEAR.
    - In ChatGPT, which shows no forms, CLEAR is asked in chat.
    - The draft is empty after.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT

## 5. Imports, reports and events (chat 5)

- **bulk_import_orders**: admin, asks to confirm
  - Type: "Import these orders:" and paste:

    ```
    order_date,customer_email,product,quantity,unit_price
    2026-12-20,info@peshawarwholesale.example,Mango juice 1L,10,330
    ```

  - Expect: a confirmation, then an import ID. The import runs in the background (queue).
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **get_import_status**
  - Type: "Did that import finish?"
  - Expect: done, with 1 order imported. A second import of the same file adds nothing.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **generate_sales_report**: task-status widget
  - Type: "Make me a sales report for July to December 2026."
  - Expect: the task-status widget shows progress, then the finished report.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **start_sales_report**
  - Type: "Build the full-year 2025 sales report for the board. An admin has to approve it before the team sees it."
  - Expect: a report ID, status running or waiting for approval.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **get_report_status**
  - Type: "Is the 2025 sales report ready yet?"
  - Expect: its status; when done, it waits for approval.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **approve_report**: admin, asks to confirm
  - Type: "I've checked the 2025 sales report. Approve it so the team can see it."
  - Expect: a confirmation, then approved.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **list_recent_events**
  - Type: "Anything new? Did any orders come in today?"
  - Expect: today's events, including the orders and the import from this run.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT

## 6. Members (chat 6, admin)

Run these once, in **one** client, because an invitation and a removal change the company. Then tick the other clients against the two read-only rows.

- **invite_member**: an admin invitation asks to confirm (type the email); a member invitation does not
  - Type: "Invite <test user B's email> to our company as a member."
  - Expect: invited straight away (a member gets no admin rights, so the server doesn't ask), with the acceptance link `<environment URL>/invitations` and an expiry 2 days ahead.
  - [ ] done in: ________
- **list_company_members**
  - Type: "Who on my team has access to Stockroom?"
  - Expect: before B joins, only A as admin (the tool lists members, not pending invitations); after B joins, B as member too.
  - [ ] claude.ai
  - [ ] Claude Desktop
  - [ ] ChatGPT
- **Between the rows:**
  1. B opens `<environment URL>/invitations` in another browser.
  2. B signs up with the invited email.
  3. Claude marks B's email as verified: `npm run user:verify-email:<env> -- <B's email>`. This is the operator check, because the server sends no email.
  4. B accepts the invitation.
- **remove_member**: asks to confirm
  - Type: "Remove <B's email> from our company."
  - Expect: a confirmation (type B's email), then B is removed: Claude checks the sign-in database no longer lists B in the company. B has no client connected in this pass, so "B's next call is refused" is proven by the automated suite instead (`test/company.test.ts`, "removal takes it away on the next call").
  - [ ] done in: ________

## 7. What a run must also show

- [ ] **No other company's data** in any answer. A's company sees only its own sales. Staging and production share nothing (plan.md).
- [ ] **Every write asked first.** Either the server's confirmation or the client's own "Allow" card came before each write.
- [ ] **No error left unexplained.** Every failure above has a note: the server's fault, the client's, or my request's.
- [ ] Claude's check of `audit_log` and Workers Logs matches the ticks.

## Runs

| Date | Environment and version | claude.ai | Claude Desktop | ChatGPT | Record |
|---|---|---|---|---|---|
| 24 to 26 December 2026 | staging, version de503942 (deployed by CI) | sections 1 to 6 passed | sections 1 to 5 passed, members list | sections 1 to 5 passed except the 8 admin tools (403, no step-up) | `test-runs/staging-2026-12-24.md` |
| 27 December 2026 | production, version 65a2be56 (commit 4b4399f, deployed from my machine) | sections 1 to 6 passed | not run | sections 1 to 3 passed except the admin tools (403, no step-up); section 4 passed except clear_draft (ChatGPT made no second call); section 5: start_sales_report and get_report_status passed, approve_report 403 as expected, the other four not reached | `test-runs/production-2026-12-27.md` |
