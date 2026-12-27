# Oracle check: 2026-12-27T08:22:57.110Z

Server: https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev/mcp. Rule: money to the paisa, rankings in order, counts exact (verification/oracle.md).

13 of 13 match.

| Case | User | Question | Tool | Result |
|---|---|---|---|---|
| 1 | A | What were our total sales in October 2026? | `get_sales_summary` | match |
| 2 | A | How did our sales go month by month from January to November 2026? | `get_sales_summary` | match |
| 3 | A | Who were our top 3 customers by revenue from July to September 2026? | `get_sales_summary` | match |
| 4 | A | Which 5 products brought in the most revenue from 1 January to 30 November 2026? | `get_sales_summary` | match |
| 5 | A | What were our sales on 1 July 2026? (the first day of a month) | `get_sales_summary` | match |
| 5b | A | The same day as an order list: the one order is dated 1 July, not 30 June | `list_orders` | match |
| 6 | A | Show me Quetta Grocers' orders in August 2026. | `list_orders` | match |
| 7 | A | What was our biggest single order ever? | `answer_business_question` | match |
| 8 | A | How much did each category bring in from July to September 2026? | `answer_business_question` | match |
| 9 | A | What were our sales in June 2025? (before the first sale) | `get_sales_summary` | match |
| 10 | B | What were our sales in October 2026? (a company with no orders) | `get_sales_summary` | match |
| 11 | B | What did Quetta Grocers order recently? (company A's customer, by its customer_id) | `list_orders` | match |
| 12 | B | Show our sales by customer for 2026. | `get_sales_summary` | match |
