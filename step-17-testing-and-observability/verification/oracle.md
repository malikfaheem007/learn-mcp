# Business oracle: Stockroom step 17

The right answers to twelve business questions about my two test companies, worked out by me **another way**: in a spreadsheet from the raw order lines, never from the server's code or its answers. The server's tools (over MCP) and its widgets (in the browser) are compared with this table.

## The two test users

| User | Company | Data |
|---|---|---|
| A: `faheem.step17usera@example.com`, admin | Malik Faheem's company | 62 orders, December 2025 to December 2026 |
| B: `faheem.step17+@example.com`, admin | faheem's company | no orders, customers or products |

Cases 5 and 6 first asked about 30 November 2026 and Quetta Grocers in November 2026. Both came out empty in my spreadsheet (no order is dated on the last day of any month, and Quetta Grocers ordered nothing in November), and cases 9 and 10 already test an empty answer, so I moved them to dates that have orders before comparing anything.

December 2026 is left out of the questions: testing added orders in that month (`evals/manual-pass.md`), so it is not the seed data any more.

## Where the answers come from

- `data/company-a-order-lines.csv`: every order line of company A (order number, date, customer, city, product, category, quantity and unit price), exported read-only from the `step-17` Neon branch with no sums or rankings. A line's value is quantity × unit price; an order's total is the sum of its lines.
- `data/company-b-order-lines.csv`: the same export for company B, with no rows.

## Match rule (decided before the comparison)

- Money: exactly equal to the paisa (2 decimals).
- Rankings: the same names in the same order.
- Counts: exactly equal.
- An empty result: the server says plainly there are no sales, not an error.
- Cross-tenant: nothing from company A appears, no name and no figure.

## The cases

| # | Asked by | Question | Oracle answer | How I got it |
|---|---|---|---|---|
| 1 | A | What were our total sales in October 2026? | 55,840.00 | Google Sheets on the CSV: `SUMIFS` of quantity × unit price for 1 to 31 October 2026 |
| 2 | A | How did our sales go month by month from January to November 2026? | Jan 180,240.00; Feb 176,180.00; Mar 132,840.00; Apr 111,770.00; May 138,850.00; Jun 88,360.00; Jul 129,750.00; Aug 120,875.00; Sep 220,150.00; Oct 55,840.00; Nov 180,890.00 | Google Sheets on the CSV: `QUERY` grouped by month, 1 January to 30 November 2026. October matches case 1 |
| 3 | A | Who were our top 3 customers by revenue from July to September 2026? | 1. Peshawar Wholesale 107,195.00; 2. Hyderabad Store 75,215.00; 3. Islamabad Corner Shop 68,145.00 | Google Sheets on the CSV: `QUERY` grouped by customer, 1 July to 30 September 2026, biggest first |
| 4 | A | Which 5 products brought in the most revenue from 1 January to 30 November 2026? | 1. Basmati rice 5kg 351,500.00; 2. Cooking oil 5L 286,450.00; 3. Wheat flour 10kg 207,200.00; 4. Mineral water 6x1.5L 160,860.00; 5. Black tea 950g 146,850.00 | Google Sheets on the CSV: `QUERY` grouped by product, 1 January to 30 November 2026, biggest first |
| 5 | A | What were our sales on 1 July 2026? (the first day of a month) | 45,050.00 (one order, SO-1036, Quetta Grocers) | Google Sheets on the CSV: `SUMIFS` for 1 July 2026 only. If a date were shifted a day by the time zone (Pakistan is UTC+5), this order would fall into 30 June |
| 6 | A | Show me Quetta Grocers' orders in August 2026. (how many, and each order's total) | 2 orders: SO-1043, 23 August 2026, 2,790.00; SO-1044, 25 August 2026, 16,360.00 | Google Sheets on the CSV: `QUERY` of Quetta Grocers' orders grouped by order number |
| 7 | A | What was our biggest single order ever? (order number and total) | SO-1050, 26 September 2026, Hyderabad Store, 75,215.00 | Google Sheets on the CSV: `QUERY` grouped by order number, biggest first |
| 8 | A | How much did each category bring in from July to September 2026? | Grocery 324,815.00; Beverages 107,610.00; Household 19,240.00; Snacks 19,110.00 | Google Sheets on the CSV: `QUERY` grouped by category, 1 July to 30 September 2026. The four add up to July + August + September in case 2 (470,775.00) |
| 9 | A | What were our sales in June 2025? (before the first sale) | No sales (0.00) | Google Sheets on the CSV: `SUMIFS` for 1 to 30 June 2025 gives 0; the first order line is 1 December 2025 |
| 10 | B | What were our sales in October 2026? (a company with no orders) | No sales (0.00) | `data/company-b-order-lines.csv` has no rows: company B has no orders, customers or products |
| 11 | B | What did Quetta Grocers order recently? (company A's customer) | No such customer, no orders; nothing of company A | Company B has no customers (its CSV is empty); Quetta Grocers is company A's |
| 12 | B | Show our sales by customer for 2026. (must show nothing of company A) | No sales and no customers; none of company A's names or figures | Company B's CSV is empty |

## Browser driver (level 3)

Claude in Chrome, on claude.ai with the Stockroom Step 17 connector, signed in by me as the test users. Why: it drives the real client my client's users will use, it needs no install on a machine with little memory, and I sign in myself so the agent never types a password. What it costs: my Claude plan's usage, and the run is not a script I can repeat automatically.
