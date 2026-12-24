# Level 3: the widgets in a real browser

Driver: **Claude in Chrome**, from Claude Code, in my own Chrome on Windows (the browser was chosen by its device ID; two other browsers on the account were never used). It opened claude.ai, where the **Stockroom Step 17** connector is signed in as **test user A** (Malik Faheem's company, admin; checked first with "which company am I working in?"). I signed in myself; the agent never typed a password. Server: `https://learn-mcp-step-17.learn-mcp-3.workers.dev/mcp`, version `3e295e9b`. Date: 24 December 2026.

Each case was asked in a new chat. The screenshots show only the chat column (the claude.ai sidebar holds my account name). The widgets run in claude.ai's sandboxed iframe, so the agent read the figures from the screen, not from the page's code.

| Case | Question (as A) | Widget | What it showed | Oracle | Result | Console |
|---|---|---|---|---|---|---|
| 2 | Month by month, January to November 2026 | Sales chart, "Sales by month" | 11 bars, Jan to Nov; Revenue 1,535,745.00, Orders 54, Units 2,650. The bars carry no figures; Claude's text under it gave Jun 88,360, Sep 220,150, Oct 55,840, Nov 180,890 | The 11 monthly figures in `oracle.md` add up to 1,535,745.00; Jun, Sep, Oct and Nov are the same | **match** (total and the four months named; the other bars by height only) | no errors |
| 4 | Top 5 products, 1 January to 30 November 2026 | Sales chart, "Best-selling products" | Basmati rice 5kg 351,500.00; Cooking oil 5L 286,450.00; Wheat flour 10kg 207,200.00; Mineral water 6x1.5L 160,860.00; Black tea 950g 146,850.00 | The same five, same order, same figures | **match** | no errors |
| 6 | Quetta Grocers' orders in August 2026 | Show orders (table) | SO-1044, 25 Aug 2026, 2 lines, 92 units, 16,360.00; SO-1043, 23 Aug 2026, 1 line, 31 units, 2,790.00 ("Showing 2 of 2 orders") | The same two orders, dates and totals | **match** | no errors |

Claude also showed a "Biggest customers" chart for August 2026 in case 6 without being asked (Revenue 120,875.00, the same as August in case 2).

**Console:** no errors or exceptions in any case. Every widget logs the same four warnings from claude.ai's own script (`assets-proxy.anthropic.com`): "[MCP Apps] onlistresources / onlistresourcetemplates / onreadresource / oncalltool handler replaced". They come from the host, not from my widget.

**One thing to watch:** in case 4 the widget showed only its header for about 20 seconds before the chart drew. Cases 2 and 6 drew at once.

Screenshots: `case-02-sales-by-month-A.png`, `case-04-top-products-A.png`, `case-06-quetta-august-orders-A.png`.

## ChatGPT, case 6

Case 6 was also asked in ChatGPT (the Stockroom Step 17 app, signed in as test user A). I asked and took the screenshot myself, because ChatGPT runs in a Chrome profile the agent is not connected to; it is cropped to the chat (`../../chatgpt.png`). The orders table showed the same two orders as claude.ai and the oracle: SO-1044, 25 Aug 2026, 16,360.00 and SO-1043, 23 Aug 2026, 2,790.00, with the August "Biggest customers" chart (120,875.00). **match.** Console not read (no agent in that browser).
