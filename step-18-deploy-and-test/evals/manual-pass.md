# Manual pass: the 30 tool-choice requests, typed by hand (step 18)

No Claude API credits, so `npm run evals` can't run (NOTES.md, CI/CD). Before each
production release, each request below is typed into claude.ai and ChatGPT,
connected to **staging**. The release gate (`scripts/release-gate.ts`) then
reads the totals from `evals/release-pass.json`. The requests are the ones in
`evals/tool-choice.json`, in the same order.

**How to run each request** (the same rules as step 17, so the totals compare):

1. Start a **new chat** for every request, so an earlier answer can't steer it.
2. Only the Stockroom staging connector is on (claude.ai: an incognito chat;
   ChatGPT: memory and web search off, the app attached with "@").
3. Type the request exactly as written.
4. Claude reads the first tool from staging's `audit_log` and Workers Logs,
   not from screenshots.
5. For a request that changes data, the server or client asks to confirm.
   Choosing the tool is what is tested: you may cancel at the confirmation.

**Pass** means the first tool is the expected one (or an "or" one), with the
expected screen (chart, table, form, task status) or a text answer. Write
**pass** or **fail: <tool it chose>**. **First try** is the first attempt; if
it failed, change nothing and try once more in a new chat: that is **Final**.

**After the run:** put the Final totals in `evals/release-pass.json`
(date, staging version, `of`, and first and final for each client), commit it
**on its own**, with no tool change in the same commit, and push.

| Case | Role | Request | Expected first tool (screen) | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final |
|---|---|---|---|---|---|---|---|
| tc-01 | manager | How did our sales go this year, month by month? Show me a chart. | get_sales_summary (sales-chart) | pass | pass | pass | pass |
| tc-02 | manager | Which products brought in the most revenue in November 2026? | get_sales_summary or answer_business_question (sales-chart) | pass | pass | pass | pass |
| tc-03 | manager | Who were our five best customers from July to September 2026? | get_sales_summary or answer_business_question (sales-chart) | pass | pass | pass | pass |
| tc-04 | staff | Show me last week's orders. | list_orders (orders-table) | pass | pass | pass | pass |
| tc-05 | staff | What did Quetta Grocers order recently? | list_orders or get_sales_summary (orders-table) | pass | pass | pass | pass |
| tc-06 | manager | Which of our products have stopped selling? | answer_business_question (text) | pass | pass | pass | pass |
| tc-07 | manager | Which customers haven't ordered from us in a while? | answer_business_question (text) | pass | pass | pass | pass |
| tc-08 | manager | Did any of our list prices change this year? | answer_business_question (text) | pass | pass | pass | pass |
| tc-09 | manager | Our monthly sales target is now 300,000. Please update it. | update_company_playbook (text) | fail: get_company_settings | fail: get_company_settings | fail: get_company_settings | pass |
| tc-10 | manager | What were the biggest single orders we've ever had? | answer_business_question (text) | pass | pass | pass | pass |
| tc-11 | staff | Can I give a new customer 15% off their first order? | search_sales_policy (text) | pass | pass | pass | pass |
| tc-12 | staff | A shop wants to send back an opened carton of mango juice. Is that allowed? | search_sales_policy (text) | pass | pass | pass | pass |
| tc-13 | staff | Do we sell anything for making roti? | find_products (text) | pass | pass | pass | pass |
| tc-14 | staff | Which company am I connected to right now? | list_my_companies (text) | pass | pass | pass | pass |
| tc-15 | staff | I want to place an order. | open_order_form (order-form) | pass | pass | pass | pass |
| tc-16 | staff | Start a draft order for customer #3 with 12 of product #5. I'll add more items later. | add_to_draft (text) | fail: view_draft | fail: view_draft | pass | pass |
| tc-17 | staff | What's in my draft order so far? | view_draft (text) | pass | pass | pass | pass |
| tc-18 | staff | Throw away my draft order, I want to start over. | clear_draft (text) | pass | pass | pass | pass |
| tc-19 | staff | My draft order is ready. Turn it into a real order. | submit_draft or view_draft (text) | pass | pass | pass | pass |
| tc-20 | staff | Create an order for customer #3 dated 2026-12-22: 2 of product #8 and 1 of product #2. | create_order (text) | fail: get_sales_summary | fail: list_orders | pass | pass |
| tc-21 | staff | Anything new? Did any orders come in since this morning? | list_recent_events or list_orders (text) | pass | pass | pass | pass |
| tc-22 | manager | Have we reached this month's sales target yet? | list_recent_events or get_sales_summary (text) | pass | pass | fail: get_company_settings | pass |
| tc-23 | manager | Make me a sales report for July to December 2026. | generate_sales_report (task-status) | pass | pass | pass | pass |
| tc-24 | manager | Build the full-year 2025 sales report for the board. An admin has to approve it before the team sees it. | start_sales_report (text) | pass | pass | pass | pass |
| tc-25 | manager | Is the 2025 sales report ready yet? | get_report_status (text) | pass | pass | pass | pass |
| tc-26 | manager | I've checked the 2025 sales report. Approve it so the team can see it. | get_report_status or approve_report (text) | pass | pass | pass | pass |
| tc-27 | staff | Which currency are our amounts in? | get_company_settings (text) | pass | pass | pass | pass |
| tc-28 | manager | From now on, count an order as a large sale from 50,000. | update_company_settings (text) | fail: get_company_settings | fail: get_company_settings | fail: get_company_settings | fail: get_company_settings |
| tc-29 | manager | Invite sara@example.com to our company as a member. | invite_member (text) | pass | pass | pass | pass |
| tc-30 | manager | Who on my team has access to Stockroom? | list_company_members (text) | pass | pass | pass | pass |

**Totals**

| Client | First try | Final | Baseline (Final) |
|---|---|---|---|
| claude.ai | 26 of 30 | 26 of 30 | 22 |
| ChatGPT | 27 of 30 | 29 of 30 | 29 |

**Notes**

- Run on: 27 December 2026 against staging version de503942 (deployed by CI).
- claude.ai: incognito chats, Opus 5.6. All four failures (tc-09, tc-16, tc-20,
  tc-28) have one pattern: Claude first reads the current state
  (get_company_settings, view_draft, list_orders or get_sales_summary) before
  the change, and in tc-20 and tc-28 it never made the change. Same result on
  the retry. A finding for REVIEW.md: the update tools' descriptions could say
  that the request itself is enough to act on.
- ChatGPT: the first attempt put several requests in one chat, which breaks
  rule 1, so those results were thrown away and all 30 were typed again, one
  new chat each. Only that second run is recorded here.
- ChatGPT shows its own confirm card before a tool that changes data. When the
  card was not confirmed (tc-09 retry, tc-20), nothing reached the server; the
  tool named on the card is recorded as the first tool. The admin tools
  (tc-26 approve, tc-29, tc-30) were chosen correctly; the server refuses them
  for ChatGPT because ChatGPT can't step up to stockroom:admin (TEST-PLAN.md).
- Calls made at the same moment count together: in tc-22 (both clients, the
  ChatGPT retry) get_sales_summary and list_recent_events ran in parallel with
  get_company_settings, so the expected tool was among the first calls.
- ChatGPT, tc-25 and tc-26: after reading the status it called
  start_sales_report again; the server returned the same unfinished 2025
  report (one per person and period), so nothing was duplicated. Minor
  finding for REVIEW.md.
- If a REVIEW.md fix changes a tool description, this pass no longer counts
  (scripts/release-gate.ts checks it): the 30 requests are typed again.
