# Manual pass: the 20 dashboard requests, typed by hand (step 19)

No Claude API credits, so `npm run eval:dashboard` can't run its two parts
(`npm run eval:dashboard -- --check` still checks the case file). Instead, each
request in `evals/dashboard-intents.json` is typed into claude.ai and ChatGPT,
connected to the production server `learn-mcp-step-20`, and scored by the same
rules as `evals/dashboard-intents.ts`.

**Before the run** (once):

- Sign in as the admin of the step-20 test company, with its demo data
  (`npm run db:seed:production`: 60 fictional orders, December 2025 to November 2026),
  company settings (currency, financial year, large sale) and a monthly target
  in the company playbook, so every panel has something to show.
- Add a draft order with one line, and run one small bulk import, so the draft
  card and the import status screen have something to show.

**How to run each request:**

1. Start a **new chat** for every request, so an earlier answer can't steer it.
2. Only the Stockroom step 20 connector is on (claude.ai: an incognito chat;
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
| di-07 | Which products are selling well this year, and which ones have gone quiet? | show_dashboard | top_products, slow_products | dashboard |
| di-08 | Break down this year's sales by city and by product category. | show_dashboard | revenue_by_city, revenue_by_category | dashboard |
| di-09 | Put together an overview of 2026 so far: revenue, number of orders, average order value and the monthly trend. | show_dashboard | revenue, orders, avg_order_value, sales_by_month | dashboard |
| di-10 | Prepare the monthly sales review for November 2026. | get_company_settings, or show_dashboard | revenue, orders, avg_order_value, target_progress, top_products, top_customers · 1 | dashboard, then orders table |
| di-11 | Compare our revenue and number of orders for July to September 2026 with the three months before. | show_dashboard | revenue, orders · 3 | dashboard |
| di-12 | What were our largest orders this year, and did any of our list prices change? | show_dashboard, or answer_business_question | largest_orders, price_changes | dashboard (text for the "or") |
| di-13 | Show me a chart of our sales by month for 2026. | get_sales_summary | not a dashboard | sales chart |
| di-14 | Which five products earned the most in October 2026? | get_sales_summary, or answer_business_question | not a dashboard | sales chart (text for the "or") |
| di-15 | Show me the orders from the last two weeks. | list_orders | not a dashboard | orders table |
| di-16 | What did Quetta Grocers order in October 2026? | list_orders, or get_sales_summary | not a dashboard | orders table |
| di-17 | I need to enter a new order for one of our shops. | open_order_form, or find_products | not a dashboard | order form |
| di-18 | What's in my draft order right now? | view_draft | not a dashboard | draft card |
| di-19 | How far along is my order import? | get_import_status | not a dashboard | import status |
| di-20 | Build the full 2026 sales report for the board. | generate_sales_report, or start_sales_report | not a dashboard | task status |

## Results

Not run yet for step 20. Step 19's results (28 December 2026, version `ad60eada`) stay in `step-19-generative-ui-dashboard/evals/dashboard-manual-pass.md`.

| Case | claude.ai first | claude.ai final | ChatGPT first | ChatGPT final |
|---|---|---|---|---|
| di-01 | | | | |
| di-02 | | | | |
| di-03 | | | | |
| di-04 | | | | |
| di-05 | | | | |
| di-06 | | | | |
| di-07 | | | | |
| di-08 | | | | |
| di-09 | | | | |
| di-10 | | | | |
| di-11 | | | | |
| di-12 | | | | |
| di-13 | | | | |
| di-14 | | | | |
| di-15 | | | | |
| di-16 | | | | |
| di-17 | | | | |
| di-18 | | | | |
| di-19 | | | | |
| di-20 | | | | |
