---
name: monthly-sales-review
description: Prepare a monthly sales review for the user's company from Stockroom's live sales data, with a dashboard, the month's orders and a short written summary with recommendations. Use when the user asks for a monthly sales review, a month-end report, "how did we do last month", or how one month compares with the month before.
---

# Monthly sales review

A review of one calendar month of the user's company's sales: what was sold, how it compares with the month before, what stands out, and what to do next. Every figure comes from Stockroom's tools, which only ever return the signed-in company's own data. Never take a figure from memory, from another chat or from another company.

## 1. Settle the month

- If the user named a month, review that one. If they said "last month", it is the calendar month before today's.
- If no month is clear, ask once which month they mean. Don't guess between two.
- Call `get_company_settings` for the company's currency, the month its financial year starts and its large-sale threshold. Use that currency for every amount. If the company has no settings yet, say amounts are in the currency the sales were recorded in, and don't name one.

## 2. Gather the figures

Months are YYYY-MM for `show_dashboard`; dates are YYYY-MM-DD for the other tools (`from` the month's first day, `to` its last).

1. `show_dashboard` for the review month (`period` from and to both the review month), titled "<Month YYYY> sales review", with these panels in this order: `revenue`, `orders`, `avg_order_value`, `target_progress`, `top_products`, `top_customers`. One screen shows the headline figures against the month before (the KPI cards compare with it), progress to the company's monthly target, and who and what drove the month. Its text gives the same figures, panel by panel, for clients without the screen.
2. `list_orders` for the review month: the month's orders as a table the user can page through.
3. Only if the review needs it:
   - `get_sales_summary` with `group_by: "month"`, `from` the first day of the month before, `to` the last day of the review month, if the user wants the two months side by side as a chart;
   - `answer_business_question` for the same month: `price_changes` if a product's revenue moved oddly, `lapsed_customers` if a regular customer is missing, `largest_orders` if one order dominates.

If the month has no sales (the dashboard's revenue is 0 and no orders), say so plainly after step 1 and stop: don't build a review of nothing.

## 3. Check the company's own playbook

If this server also offers the **company-playbook** skill, load it. It holds the company's monthly target, product terms and sign-off steps, set by a company admin. The dashboard's `target_progress` card already compares the month's revenue with that target; use its figures, and end the review with the sign-off steps. If there is no target (the card says so), leave the target out and don't invent one.

## 4. Write the review

The dashboard and the table are on screen (their tools already say not to copy their rows), so write a short review under them, in this order (the shape is in [references/summary-format.md](references/summary-format.md)):

- **The month in one line:** revenue, orders and units, and the change from the month before, as an amount and a percentage.
- **Against the target**, if the playbook has one: above or below, and by how much.
- **What drove it:** the top two or three products and customers, and anything unusual from step 5.
- **Recommendations:** two or three concrete next steps that follow from the figures, each tied to the figure behind it.
- **Sign-off**, if the playbook has steps: list them as written.

## Rules

- Percentages to one decimal place. Amounts exactly as the tools give them (their descriptions hold the currency rule).
- Call a change "up" or "down" only from the two months' figures, never from a feeling.
- If a call fails, say which figure is missing and carry on with the rest; don't fill the gap with an estimate.
- This skill only reads. Never create an order or change settings while preparing a review.
