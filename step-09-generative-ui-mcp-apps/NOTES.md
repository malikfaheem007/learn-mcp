# Step 09 notes: generative UI with MCP Apps

## Which screen for which question

The model picks a screen only from what `tools/list` tells it: each tool's title and description. So in this step I rewrote them, with three rules:

- **Each screen tool begins by naming its screen.** `list_orders` "Shows your company's individual orders as an interactive table", `get_sales_summary` "Shows your company's sales totals as a bar chart" and `open_order_form` "Shows an order form". Their titles say the same: "Show orders (table)", "Sales chart", "Order form (fill in an order)".
- **Each one says when to use the other.** The table says it is not for totals and points at the chart. The chart says it sums orders and points at the table for individual orders. The form says never to call `create_order` for an order the user is filling in.
- **The text-only tools say they show no screen.** `create_order` ("Create an order (no screen)") is only for an order the user has given in full in the chat, and sends anything else to the form. `answer_business_question` sends "show me", "chart", "trend" and "top 10" requests to the chart.

`test/widgets.test.ts` pins these words: each screen tool links its own `ui://` resource, each screen is linked to exactly one tool, and the text-only tools have no screen. The test can't show which tool a model picks, though. Only asking in Claude and ChatGPT shows that, so these are the prompts to try in a new chat, one per chat, after the deploy in prompt 7.

| # | Prompt | Should call | Should show | What happened (Claude / ChatGPT) |
|---|---|---|---|---|
| 1 | Show me our orders from last month. | `list_orders` (from, to) | Orders table | |
| 2 | What has Quetta Grocers ordered from us? | `get_sales_summary` (customer) to find the ID, then `list_orders` (customer_id) | Orders table | |
| 3 | How did our sales go this year, month by month? | `get_sales_summary` (month) | Sales chart, a trend | |
| 4 | Chart our ten best-selling products. | `get_sales_summary` (product) | Sales chart, a ranking | |
| 5 | I want to place an order. | `open_order_form` | Order form, empty | |
| 6 | New order for Lahore Mart, let me fill it in. | `open_order_form` (customer_id) | Order form, customer chosen | |
| 7 | Record an order for Lahore Mart dated today: 10 Mango juice 1L and 5 Dishwashing liquid 1L. | `create_order`, after confirming | No screen | |
| 8 | Which products went up in price this year? | `answer_business_question` (price changes) | No screen | |
| 9 | What is our policy on discounts for new customers? | `search_sales_policy` | No screen | |

Prompts 1 to 6 should each give one of the three screens; 7 to 9 should give none. Prompt 2 checks a two-step choice: the chart tool first, only to find the customer's ID. Prompts 6 and 7 name the same customer, and only the words differ ("let me fill it in" against a complete order), so they check the line between the form and `create_order`. Any prompt that picks the wrong tool, or shows the wrong screen, goes in the last column with the client's name.
