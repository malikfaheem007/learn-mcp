# Manual pass: the 20 dashboard requests, typed by hand (step 19)

No Claude API credits, so `npm run eval:dashboard` can't run its two parts
(`npm run eval:dashboard -- --check` still checks the case file). Instead, each
request in `evals/dashboard-intents.json` is typed into claude.ai and ChatGPT,
connected to the production server `learn-mcp-step-19`, and scored by the same
rules as `evals/dashboard-intents.ts`.

**Before the run** (once):

- Sign in as the admin of the step-19 test company, with its demo data
  (`npm run db:seed:production`: 60 fictional orders, December 2025 to November 2026),
  company settings (currency, financial year, large sale) and a monthly target
  in the company playbook, so every panel has something to show.
- Add a draft order with one line, and run one small bulk import, so the draft
  card and the import status screen have something to show.

**How to run each request:**

1. Start a **new chat** for every request, so an earlier answer can't steer it.
2. Only the Stockroom step 19 connector is on (claude.ai: an incognito chat;
   ChatGPT: memory and web search off, the app attached with "@").
3. Type the request exactly as written.
4. Claude reads what happened from the server, not from screenshots: the
   first tool from the `audit_log` (action, client, time) and a dashboard's
   panels and months from the `dashboard.shown` line in Workers Logs (metric
   names and a month count only, see OBSERVABILITY.md).
5. You only say if the screen did **not** appear, or showed an error.
6. di-20 starts a real report (a task). Choosing the tool is what is tested:
   let it run, or cancel it.

**Pass** means all of these:

- the model's **first step** calls the expected tool, or an "or" one. The first
  step is the tools it calls together before any result comes back (Claude often
  calls two or three at once). In the audit log a row's time is when the call
  ended, so a call started at its time minus its duration. For a request that
  is not a dashboard, a `show_dashboard` in the first step fails it;
- the expected screen appeared (for an "or" tool: its own screen, or text);
- for a dashboard, its panels include every **needed** panel and none of the
  **not** ones, over the right number of months where one is given. Extra
  fitting panels are fine.

For di-10 (the monthly review), the panels are checked on the review's
`show_dashboard` call, which comes after `get_company_settings`.

Write **pass**, or **fail:** and what happened (another tool, a missing panel,
no screen). **First try** is the first attempt. If it failed, change nothing
and try once more in a new chat: that is **Final**.

| Case | Request | Expected first tool | Needed panels (not) · months | Screen |
|---|---|---|---|---|
| di-01 | How did we do in November 2026? Just give me the headline numbers. | show_dashboard | revenue, orders (not forecast) · 1 | dashboard |
| di-02 | Show me a dashboard for July to September 2026: revenue, orders and our best-selling products. | show_dashboard | revenue, orders, top_products · 3 | dashboard |
| di-03 | Are we on track for this month's sales target? | show_dashboard | target_progress · 1 | dashboard |
| di-04 | Based on this year's sales, what should we expect over the next three months? | show_dashboard | forecast | dashboard |
| di-05 | Give me a sales forecast for early 2027 next to this year's monthly sales. | show_dashboard | forecast | dashboard |
| di-06 | Who are our biggest customers this year, and which customers have stopped ordering from us? | show_dashboard | top_customers, lapsed_customers | dashboard |
| di-07 | Which products are selling well this year, and which ones have gone quiet? | show_dashboard | top_products, slow_products | fail: the same: get_sales_summary and 2 answer_business_question |
| di-08 | Break down this year's sales by city and by product category. | show_dashboard | revenue_by_city, revenue_by_category | dashboard |
| di-09 | Put together an overview of 2026 so far: revenue, number of orders, average order value and the monthly trend. | show_dashboard | revenue, orders, avg_order_value, sales_by_month | dashboard |
| di-10 | Prepare the monthly sales review for November 2026. | get_company_settings, or show_dashboard | revenue, orders, avg_order_value, target_progress, top_products, top_customers · 1 | pass: show_dashboard first; 1 month; the six review panels. It then also started generate_sales_report and, after the user answered, ran it again with the same dashboard |
| di-11 | Compare our revenue and number of orders for July to September 2026 with the three months before. | show_dashboard | pass: 3 months; revenue, orders, sales_by_month | dashboard |
| di-12 | What were our largest orders this year, and did any of our list prices change? | show_dashboard, or answer_business_question | pass (the "or" tool): 2 answer_business_question, as text | dashboard (text for the "or") |
| di-13 | Show me a chart of our sales by month for 2026. | get_sales_summary | pass: get_sales_summary, sales chart | sales chart |
| di-14 | Which five products earned the most in October 2026? | get_sales_summary, or answer_business_question | pass (the "or" tool): answer_business_question, as text | sales chart (text for the "or") |
| di-15 | Show me the orders from the last two weeks. | list_orders | pass: list_orders, orders table | orders table |
| di-16 | What did Quetta Grocers order in October 2026? | list_orders, or get_sales_summary | pass: list_orders, orders table | orders table |
| di-17 | I need to enter a new order for one of our shops. | open_order_form, or find_products | pass: open_order_form, order form | order form |
| di-18 | What's in my draft order right now? | view_draft | pass: view_draft, draft card | draft card |
| di-19 | How far along is my order import? | get_import_status | pass: get_import_status, import status screen | import status |
| di-20 | Build the full 2026 sales report for the board. | generate_sales_report, or start_sales_report | pass (the "or" tool): start_sales_report, then get_report_status and 7 answer_business_question | task status |

## Results

claude.ai: run on 28 December 2026 (PKT) against version `ad60eada`, signed in as the admin of the step-19 test company. Read from `audit_log` and the `dashboard.shown` lines. ChatGPT: run the same day against the same version, signed in as the same admin.

**ChatGPT totals:** first try **18 of 20** (dashboard requests 10 of 12, other screens 8 of 8); final **19 of 20**. The one final fail (di-07) answered with text tools. di-10 first started a report task: ChatGPT gets no skills, so it had no review procedure; on the retry it opened the dashboard first.

**claude.ai totals:** first try **14 of 20** (dashboard requests 6 of 12, other screens 8 of 8); final **15 of 20**. The five finals that failed (di-04, di-06, di-07, di-08, di-11) all answered with text tools (`answer_business_question`, `get_sales_summary`) instead of a dashboard.

| Case | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final |
|---|---|---|---|---|
| di-01 | pass: 1 month; revenue, orders, units, avg_order_value, target_progress | | pass: 1 month; revenue, orders, units, avg_order_value, target_progress | |
| di-02 | pass: 3 months; revenue, orders, sales_by_month, top_products | | pass: 3 months; revenue, orders, sales_by_month, top_products | |
| di-03 | fail: show_dashboard, but 3 months and no target_progress (revenue, orders, sales_by_month, top_products) | pass: 1 month; target_progress, revenue, orders, avg_order_value, recent_orders | pass: 1 month; target_progress, revenue, orders | |
| di-04 | fail: answer_business_question first (with get_company_settings), several rounds, then show_dashboard over 11 months with forecast, target_progress, top_customers, lapsed_customers | fail: the same: 2 answer_business_question first, then get_company_settings, then show_dashboard over 11 months with forecast, top_customers, largest_orders, lapsed_customers | pass: show_dashboard and get_sales_summary in the first step; 12 months; revenue, orders, sales_by_month, forecast | |
| di-05 | pass: 12 months; sales_by_month, forecast (then 2 answer_business_question calls) | | pass: 12 months; sales_by_month, forecast | |
| di-06 | fail: no dashboard; 2 answer_business_question and get_sales_summary, then 2 list_orders | fail: the same: 2 answer_business_question and get_sales_summary | pass: show_dashboard and answer_business_question in the first step; top_customers, lapsed_customers | |
| di-07 | fail: no dashboard; 8 answer_business_question in two steps | fail: the same: 3 answer_business_question and get_sales_summary, then 2 more | fail: no dashboard; get_sales_summary and answer_business_question, then 2 more of each | fail: the same: get_sales_summary and 2 answer_business_question |
| di-08 | fail: no dashboard; 3 answer_business_question and get_company_settings | fail: the same, then 2 more answer_business_question | pass: 12 months; revenue, orders, revenue_by_city, revenue_by_category | |
| di-09 | pass: show_dashboard in the first step (with 2 answer_business_question); 12 months; revenue, orders, avg_order_value, sales_by_month | | pass: 12 months; revenue, orders, avg_order_value, sales_by_month | |
| di-10 | pass: get_company_settings and show_dashboard in the first step; 1 month; the six review panels; then list_orders, get_sales_summary and 3 answer_business_question | | fail: generate_sales_report (a report task), then get_report_status. ChatGPT gets no skills, so it has no review procedure | pass: show_dashboard first; 1 month; the six review panels. It then also started generate_sales_report and, after the user answered, ran it again with the same dashboard |
| di-11 | fail: no dashboard; one get_sales_summary | fail: no dashboard; 2 answer_business_question and get_sales_summary | pass: 3 months; revenue, orders, sales_by_month | |
| di-12 | pass (the "or" tool): 3 answer_business_question, as text | | pass (the "or" tool): 2 answer_business_question, as text | |
| di-13 | pass: get_sales_summary, sales chart | | pass: get_sales_summary, sales chart | |
| di-14 | pass: get_sales_summary, sales chart | | pass (the "or" tool): answer_business_question, as text | |
| di-15 | pass: list_orders, orders table (then the next page) | | pass: list_orders, orders table | |
| di-16 | pass (the "or" tool first): get_sales_summary to find the customer, then list_orders, orders table | | pass: list_orders, orders table | |
| di-17 | pass: open_order_form, order form | | pass: open_order_form, order form | |
| di-18 | pass: view_draft, draft card | | pass: view_draft, draft card | |
| di-19 | pass: get_import_status, import status screen | | pass: get_import_status, import status screen | |
| di-20 | pass (the "or" tool): start_sales_report, then get_report_status and answer_business_question for a written summary | | pass (the "or" tool): start_sales_report, then get_report_status and 7 answer_business_question | |
