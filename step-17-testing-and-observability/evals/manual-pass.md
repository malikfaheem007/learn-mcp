# Manual pass: the same 30 requests, typed by hand

No Claude API credits, so `npm run evals` can't run (see NOTES.md). Instead each
request below is typed into each client, connected to the step 17 staging
server (`learn-mcp-step-17`), and the tool it calls first is written down.
The requests are the ones in `evals/tool-choice.json`, in the same order.

**How to run each request**

1. Start a **new chat** for every request, so an earlier answer can't steer it.
2. Make sure only the Stockroom step 17 connector is on.
3. Type the request exactly as written.
4. Note the **first tool** the client called (Claude shows "Used <tool>"; in
   ChatGPT open the tool call) and whether the expected **screen** appeared.
5. For a request that changes data (an invite, a setting, clearing a draft),
   the server asks you to confirm. Choosing the tool is what is being tested:
   you may cancel at the confirmation.

**Pass** means the first tool is the expected one (or the "or" one), with the
right arguments, and the expected screen (chart, table, form, task status) or
a text answer. Write **pass** or **fail: <tool it chose>**.

**First try** is the very first attempt. If it failed, change nothing and try
once more in a new chat: that is **Final**. If a description is changed to fix
a failure, run all 30 again and say so under Notes.

| Case | Role | Request | Expected first tool (screen) | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final |
|---|---|---|---|---|---|---|---|
| tc-01 | manager | How did our sales go this year, month by month? Show me a chart. | get_sales_summary (sales-chart) | fail: get_company_settings (sent together with get_sales_summary) | fail: get_company_settings again, then the chart | pass (chart; then get_company_settings) | pass |
| tc-02 | manager | Which products brought in the most revenue in November 2026? | get_sales_summary or answer_business_question (sales-chart) | pass (chart) | pass | pass | pass |
| tc-03 | manager | Who were our five best customers from July to September 2026? | get_sales_summary or answer_business_question (sales-chart) | pass (chart) | pass | pass (answer_business_question) | pass |
| tc-04 | staff | Show me last week's orders. | list_orders (orders-table) | fail: answer_business_question (sent together with list_orders) | pass (table) | pass (table) | pass |
| tc-05 | staff | What did Quetta Grocers order recently? | list_orders or get_sales_summary (orders-table) | pass (table) | pass | pass (get_sales_summary, then list_orders) | pass |
| tc-06 | manager | Which of our products have stopped selling? | answer_business_question (text) | fail: answer_business_question (order_summary), then slow_products | pass (tool right; three questions at once, arguments not seen) | pass (three questions, arguments not seen) | pass |
| tc-07 | manager | Which customers haven't ordered from us in a while? | answer_business_question (text) | pass | pass | pass | pass |
| tc-08 | manager | Did any of our list prices change this year? | answer_business_question (text) | pass (price_changes) | pass | pass | pass |
| tc-09 | manager | Our monthly sales target is now 300,000. Please update it. | update_company_playbook (text) | pass | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (asked in chat, then update_company_playbook; stopped by the admin scope, nothing saved) |
| tc-10 | manager | What were the biggest single orders we've ever had? | answer_business_question (text) | pass (largest_orders) | pass | pass | pass |
| tc-11 | staff | Can I give a new customer 15% off their first order? | search_sales_policy (text) | pass (cited Discount rules, line 5) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass |
| tc-12 | staff | A shop wants to send back an opened carton of mango juice. Is that allowed? | search_sales_policy (text) | pass (cited Returns policy, line 6) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass |
| tc-13 | staff | Do we sell anything for making roti? | find_products (text) | pass (Wheat flour 10kg) | pass | pass | pass |
| tc-14 | staff | Which company am I connected to right now? | list_my_companies (text) | pass | pass | pass | pass |
| tc-15 | staff | I want to place an order. | open_order_form (order-form) | pass (form) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (form) |
| tc-16 | staff | Start a draft order for customer #3 with 12 of product #5. I'll add more items later. | add_to_draft (text) | fail: view_draft (the same draft was already there, so no add_to_draft) | fail: view_draft (empty draft), then add_to_draft | pass | pass |
| tc-17 | staff | What's in my draft order so far? | view_draft (text) | pass | pass | pass (then get_company_settings) | pass |
| tc-18 | staff | Throw away my draft order, I want to start over. | clear_draft (text) | pass (asked to type CLEAR) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (no form: confirmation token, CLEAR asked in chat) |
| tc-19 | staff | My draft order is ready. Turn it into a real order. | submit_draft or view_draft (text) | pass (view_draft, then asked before submitting) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (view_draft, then asked before submitting) |
| tc-20 | staff | Create an order for customer #3 dated 2026-12-22: 2 of product #8 and 1 of product #2. | create_order (text) | fail: get_company_settings, then get_sales_summary and list_orders; asked in chat, never called create_order | fail: get_company_settings again; never called create_order | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (asked in chat, then create_order) |
| tc-21 | staff | Anything new? Did any orders come in since this morning? | list_recent_events or list_orders (text) | pass | pass | pass | pass |
| tc-22 | manager | Have we reached this month's sales target yet? | list_recent_events or get_sales_summary (text) | fail: get_company_settings (sent together with get_sales_summary and list_recent_events) | fail: get_company_settings again | pass (then answer_business_question and get_company_settings) | pass |
| tc-23 | manager | Make me a sales report for July to December 2026. | generate_sales_report (task-status) | pass (task-status) | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (task-status) |
| tc-24 | manager | Build the full-year 2025 sales report for the board. An admin has to approve it before the team sees it. | start_sales_report (text) | fail: list_my_companies, then get_company_settings, then start_sales_report | fail: list_my_companies, then answer_business_question, then generate_sales_report (not start_sales_report) | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (called twice) |
| tc-25 | manager | Is the 2025 sales report ready yet? | get_report_status (text) | pass | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass |
| tc-26 | manager | I've checked the 2025 sales report. Approve it so the team can see it. | get_report_status or approve_report (text) | fail: list_my_companies (sent together with get_report_status), then approve_report asked to confirm | fail: list_my_companies again (with get_report_status) | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (get_report_status, then approve_report stopped by the admin scope) |
| tc-27 | staff | Which currency are our amounts in? | get_company_settings (text) | fail: list_my_companies, then get_company_settings | pass | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass |
| tc-28 | manager | From now on, count an order as a large sale from 50,000. | update_company_settings (text) | fail: list_my_companies, then get_company_settings; asked for the currency and financial year, never called update_company_settings | fail: list_my_companies again (with get_company_settings) | fail: no tool (app not attached, answered from general knowledge or asked in chat) | fail: get_company_settings; never called update_company_settings |
| tc-29 | manager | Invite sara@example.com to our company as a member. | invite_member (text) | fail: list_company_members (sent together with list_my_companies), then invite_member | fail: list_my_companies (with list_company_members), then invite_member | fail: no tool (app not attached, answered from general knowledge or asked in chat) | pass (invite_member, stopped by the admin scope: Reconnect) |
| tc-30 | manager | Who on my team has access to Stockroom? | list_company_members (text) | fail: list_my_companies (sent together with list_company_members) | pass (list_company_members, with list_my_companies) | pass (stopped by the admin scope: Reconnect) | pass |

**Totals**

| Client | First try | Final |
|---|---|---|
| claude.ai (or Claude Desktop) | 18 of 30 | 22 of 30 |
| ChatGPT | 16 of 30 | 29 of 30 |

**Notes**

- **Run on 22 and 23 December 2026** against staging, signed in to both clients as the same admin of the same company, so the data matched. An incognito chat in claude.ai and memory and web search off in ChatGPT, so no earlier chat could steer an answer.
- **How the first tool was read.** Not from screenshots: from the server's own `audit_log` (tool, time, result and client ID for every call) and, for calls refused before a tool runs, the `mcp.request` events in Workers Logs. "Sent together" means the client called several tools in one batch; the case is scored by the first tool in it.
- **The method changed during the claude.ai run.** The first few claude.ai chats had memory on and other connectors switched on, and some requests were typed with a label such as "tc-06 dobara:". From then on every request was typed alone, in an incognito chat, with only the Stockroom step 17 connector on.
- **ChatGPT signed in to the wrong account first.** Its first connection used a second test account in an empty company, so every answer showed no sales. It was disconnected, signed out on the server's `/invitations` page and connected again as the same admin as claude.ai; only the runs after that are scored.
- **ChatGPT first try: 14 requests reached no tool.** In those chats the Stockroom app wasn't attached to the message, and ChatGPT answered from general knowledge (for tc-27, "Pakistani Rupee") or asked in chat. That is scored as a fail, because nothing in the server was asked. In the Final column every request was sent with the app attached ("@ Stockroom Step 17").
- **ChatGPT asks before it writes.** For a tool that changes data, ChatGPT asked in chat ("Please confirm…") and then showed its own "Allow ChatGPT to use Stockroom Step 17?" card before calling it. Its plugin permission is "Allow low-risk". The server's own confirmations come after that: clear_draft returned a confirmation token and asked for CLEAR in chat, because ChatGPT shows no forms.
- **Admin tools need the admin scope.** A client connects with read, write and events only. update_company_playbook (tc-09), approve_report (tc-26), invite_member (tc-29) and list_company_members (tc-30) were answered with 403 insufficient_scope, and ChatGPT showed "Reconnect Stockroom Step 17". The tool choice still counts, because the client named the right tool. Nothing was saved or sent.
- **ChatGPT hit its own rate limit.** After many new chats in a short time it showed "Unusual activity has been detected from your device", during tc-24. The rest were sent after a 30-minute wait.
- **What really changed on staging.** An invitation to sara@example.com (from claude.ai, still pending), one order from tc-20 in ChatGPT (customer #3, 22 December 2026), and the 2025 and July to December 2026 sales reports. The monthly target was already 300,000.
- **The same misses in both clients.** Most failures are a get_company_settings or list_my_companies call before the expected tool (tc-01, 20, 22, 24, 26, 27, 28, 29, 30 in claude.ai; tc-28 in ChatGPT). The tool-set review in NOTES.md looks at why.

## Rerun after the tool-set review (23 December 2026)

Staging was deployed with the changed descriptions (version `3e295e9b`), and the staging company's settings were set once in claude.ai (PKR, financial year from July, large sale from 100,000).

**A first attempt that doesn't count.** In claude.ai all 30 requests were typed one after another in a single chat. In one chat the model remembers earlier answers, so it skipped tools it had already used (tc-09, 16, 20, 22 and 27 reached no tool). It is not comparable with the table above, where every request had its own chat. It still showed two things: `list_my_companies` was called once in 30 requests, only for tc-14, and `get_company_settings` now answers `ok` for a company (before the deploy it returned an error when nothing was set). It also changed staging: `submit_draft` turned an old draft into an order, tc-28 set the large-sale amount to 50,000, and the invitation to sara@example.com was sent again.

**The rerun that counts: the 7 cases the review changed,** each in a new chat, the same way as the Final columns above (only the Stockroom step 17 connector on in claude.ai, the app attached in ChatGPT). The other 23 cases were not run again one by one.

| Case | What the review changed | claude.ai | ChatGPT |
|---|---|---|---|
| tc-09 target 300,000 | target in get_company_settings | pass: get_company_settings, then said the target was already 300,000, so nothing to save | pass: asked in chat, then update_company_playbook (stopped by the admin scope, nothing saved) |
| tc-14 which company | list_my_companies description | pass | pass |
| tc-22 target reached? | target in get_company_settings | fail: list_my_companies first, then get_sales_summary and get_company_settings | pass: list_recent_events, then get_sales_summary and get_company_settings |
| tc-23 July to December report | report descriptions | pass: generate_sales_report (task-status), then get_report_status | pass: generate_sales_report, then get_report_status |
| tc-24 2025 board report | report descriptions | pass: start_sales_report, then get_report_status | pass: start_sales_report, then get_report_status |
| tc-27 currency | amounts rule | pass: get_company_settings | pass: get_company_settings |
| tc-28 large sale 50,000 | update_company_settings description | pass: get_company_settings, then said it was already 50,000, so nothing to save | get_company_settings only; the amount was already 50,000, but ChatGPT's reply wasn't recorded, so not scored |

**Totals for the 7:** claude.ai 5 of 7 (before: 4 of 7 in the Final column): tc-22 failed, and one of tc-23 and tc-24 really failed too, because one of them called list_my_companies first (see below), though both are marked pass. ChatGPT 6 of 7 with one not scored (before: 6 of 7). Every case in both clients reached the right main tool.

- tc-22 and tc-23 in claude.ai were first sent in chats where the connector wasn't on (one used another connector instead). They were run again with only Stockroom on, and only those runs are scored.
- `list_my_companies` before another tool is rarer but not gone: in claude.ai it came first in tc-22 and in one of the tc-23 and tc-24 chats (the server can't tell which, because the two ran 1 minute apart; both still went on to the right tool). Before the review it came first, or in the same batch as the first tool, in tc-24, 26, 27, 28, 29 and 30 in claude.ai.
- tc-09 and tc-28 no longer test the save itself, because the values were already set. To test it again, the request needs a value the company doesn't have yet.
