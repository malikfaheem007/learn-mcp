# Level 3: the widgets in a real browser (staging, release 1.0.0)

Driver: **Claude in Chrome**, from Claude Code, in my own Chrome on Windows. The browser was chosen by its device ID, and the two other browsers on the account were never used. It opened claude.ai in an incognito chat with the **Stockroom Step 18 Staging** connector, signed in as **test user A** (Malik Faheem's company, admin). I signed in myself, and the agent never typed a password.

- **Server:** `https://learn-mcp-step-18-staging.learn-mcp-3.workers.dev/mcp`
- **Version:** `bf153d48-5dbc-484c-b727-c53c50b99b2f`, deployed by CI from commit `b800cd7`
- **Date:** 27 December 2026

Each case was asked in a new incognito chat, so no answer could lean on an earlier one. The screenshots show only the chat column. The widgets run in claude.ai's sandboxed iframe, so the agent read the figures from the screen, not from the page's code.

| Case | Question (as A) | Widget | What it showed | Oracle | Result | Console |
|---|---|---|---|---|---|---|
| 2 | Month by month, January to November 2026 | Sales chart, "Sales by month" | <ul><li>11 bars, Jan to Nov</li><li>Revenue 1,535,745.00, Orders 54, Units 2,650</li><li>The bars carry no figures. Claude's text under the chart gave Jan 180,240, Apr 111,770, Jun 88,360, Jul 129,750, Sep 220,150, Oct 55,840 and Nov 180,890</li></ul> | The total and those seven months are the same in `oracle.md` | **match**: the total and the seven months named. The other four bars were checked by height only | no errors |
| 4 | Top 5 products, 1 January to 30 November 2026 | Sales chart, "Best-selling products" (top 5 of 11) | <ol><li>Basmati rice 5kg 351,500.00</li><li>Cooking oil 5L 286,450.00</li><li>Wheat flour 10kg 207,200.00</li><li>Mineral water 6x1.5L 160,860.00</li><li>Black tea 950g 146,850.00</li></ol> | The same five, in the same order, with the same figures | **match** | no errors |
| 6 | Quetta Grocers' orders in August 2026 | Show orders (table) | <ul><li>"Showing 2 of 2 orders"</li><li>SO-1044, 25 Aug 2026, 2 lines, 92 units, 16,360.00</li><li>SO-1043, 23 Aug 2026, 1 line, 31 units, 2,790.00</li></ul> | The same two orders, dates and totals | **match** | no errors |

In case 6, Claude also showed a "Biggest customers" chart for August 2026 without being asked. Its revenue was 120,875.00, the same as August in case 2.

**Staging data:** staging holds 19 extra order lines dated 20 to 27 December 2026, made during the manual tool-choice pass. None of the three questions covers December, so the oracle answers still apply (see `../oracle-results.md` and `../data/staging-company-a-order-lines.csv`).

**Console:**
- No errors or exceptions in any case.
- Each widget logs the same four warnings from claude.ai's own script (`assets-proxy.anthropic.com`): "[MCP Apps] onlistresources / onlistresourcetemplates / onreadresource / oncalltool handler replaced". They come from the host, not from my widget, and step 17 saw the same four.

## What went wrong first

The first two tries of case 2 used the wrong server. In claude.ai, the **Stockroom Step 18 Staging** connector was switched off and another learner's "step 18 staging" connector was switched on.

- Claude answered from that other server, with 2025 data that is not mine. It even said it was using "Stockroom Step 18 Staging".
- Nothing from those two tries is kept here.
- With my approval, the agent switched my connector on and the other one off. Then it asked all three cases again in new chats.

**Lesson:** before a browser check, look at which connectors are switched on. Also check the connector name on the widget's header (here "Stockroom Step 18 Staging"), not only what Claude says.

Screenshots: `case-02-sales-by-month-A.png`, `case-04-top-products-A.png`, `case-06-quetta-august-orders-A.png`.
