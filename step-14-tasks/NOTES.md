# Step 14 notes: Tasks

**Live server:** https://learn-mcp-step-14.learn-mcp-cd0.workers.dev/mcp

Like steps 12 and 13, this step runs in the second Cloudflare account and the
`learn-mcp-2` Neon project (branch `step-14`), because the first ones are full
and their servers stay live for grading.

## What step 14 adds

- **`generate_sales_report` as an MCP task** (the Tasks extension,
  `io.modelcontextprotocol/tasks`). A client that declares the extension gets a
  task straight away. Its task ID is the report's ID in Neon and the ID of the
  step 13 Workflow run that builds it. A report covers 1 to 24 whole months
  (migration `0014`).
- **`tasks/get`** gives the task's status (`working`, `input_required`,
  `completed`, `failed`, `cancelled`). The progress comes from the Workflow's
  steps, for example "Reading orders: page 2 of 4". Once the report is saved,
  the task is `completed` and its result is the report.
- **Confirming a long report.** A report over 12 months stops before reading
  any orders. Its task goes to `input_required` with a form that states the
  months and orders. The Workflow waits (`step.waitForEvent`) for the answer the
  client sends with `tasks/update`. The answer counts only from the user who
  started the task, and only while they are still a member of the company. The
  run checks that again every hour it waits, and gives up after 24 hours.
- **`tasks/cancel`** marks the report cancelled and terminates its Workflow run.
- **The `TaskStatus` widget** (MCP Apps) shows the report's stages and a
  progress bar, then the finished report. It follows the report by calling
  `get_report_status` every 5 seconds through the host.
- **The fallback.** A client without Tasks gets a `run_id` and follows it with
  `get_report_status`, as in step 13. For a long report it first gets the size
  and nothing starts, then calls again with `confirm_large: true` once the user
  says yes (the widget's **Build it** button does the same).

## Client support

The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
(checked 2026-12-18) shows no Tasks support yet for Claude or ChatGPT: the Tasks
column is empty for both. This step's README says Claude has supported Tasks
for Pro, Max and Ultra plans since 2026-11-24. What each client did in my
tests is in the test results below.

## Test plan

Months with sales: my company's copy of the demo sales runs from December 2025
to November 2026 (60 orders).

| # | What I do | What should happen |
|---|---|---|
| 1. Start and watch | Ask: "Generate a sales report from 2025-12 to 2026-11." | `generate_sales_report` runs. The TaskStatus widget shows the stages moving (count, read, save), then revenue, 60 orders and the top products and customers. With Tasks, the client follows the task to `completed`. |
| 2. Confirm a long report | Ask: "Generate a sales report from 2025-01 to 2026-11." | 23 months is over a year, so it asks first. With Tasks: a form "covers 23 months … and 60 orders … Build it?". Without Tasks: the widget shows the size and **Build it**, or the model asks me. After my yes, the report is built. |
| 3. Cancel | Ask for 2025-02 to 2026-11 and, at the size question, say no (or stop the task in the client). | The report is cancelled before any orders are read. `get_report_status` shows `cancelled` with the reason. |
| 4. Retrieve | In a new chat, ask: "Show the status of my latest sales report." | `get_report_status` gives the report, still waiting for an admin to approve it. |
| 5. Another company | Signed in as my second account, in another company, ask for the status of my first account's run ID. | "No report with this ID": the same answer as for an ID nobody has. |

## Test results

Tested on 2026-12-18, one account in each client, each in its own company with
a copy of the demo sales.

**Claude (claude.ai)** (`claude.png`)

- Claude used the fallback, not Tasks: `generate_sales_report` answered with a
  run ID, and no size form appeared. So the plain two-call way was tested here.
- 1. Start and watch: the TaskStatus widget showed the three stages ticked, a
  full bar, then the report: 1,703,715.00 revenue, 60 orders, 2,932 units, 8
  customers, best month September 2026, and the top products and customers.
- 2. Confirm: for January 2025 to November 2026 the widget said "covers 23
  months and 60 orders … Nothing has started yet" with **Build it**. Pressing
  Build it started the report, and the widget followed it to the finished
  report. When I then said yes in the chat, the server gave back the same report
  ("already built") instead of starting a second one.
- 3. Cancel: for February 2025 to November 2026 I said no. Nothing started, and
  no report was recorded.
- 4. Retrieve: in a new chat, "Show the status of my latest sales report" gave
  the January 2025 to November 2026 report, waiting for approval. Claude also
  said it wasn't the one I had just declined.

**ChatGPT (ChatGPT Plugins)** (`chatgpt.png`)

- ChatGPT also used the fallback (no Tasks).
- My first sign-in from ChatGPT made a new account in a new company with no
  sales. The report failed with "Your company has no orders in that period, so
  there is nothing to report", and the widget marked the stage where it stopped.
  A 21-month report there showed the size question with 0 orders. After copying
  the demo sales into that company too:
- 1. Start and watch: the widget showed the stages ticked and the same report
  (60 orders, 1,703,715.00). As an admin of that company I then approved it,
  and it was published.
- 5. Another company: asking for the status of the Claude account's report
  (another company's run ID) gave "There is no report with this ID that you can
  see in this company."

**Not testable in these clients:** the `input_required` form, `tasks/update` and
`tasks/cancel`, because neither client used Tasks on 2026-12-18. The tests in
`test/report-tasks.test.ts` and `test/tenancy/cross-tenant.test.ts` cover them.

## Tests

- `test/report-tasks.test.ts`: the task lifecycle, the size form, answers from
  someone else, a starter removed while the task waits, cancelling while the
  report waits and while it is still being built (the Workflow run ends
  `terminated`), and the TaskStatus widget's reading of real results.
- `test/report-workflow.test.ts`: the Workflow's confirmation rounds, a starter
  removed with no answer, 24 hours with no answer.
- `test/tenancy/cross-tenant.test.ts`: company A sends company B's real task ID
  to `tasks/get`, `tasks/update` and `tasks/cancel` and gets "Task not found",
  exactly as for an unknown ID, and B's task is left alone.
- `test/widget-report.test.ts`: the widget's helpers.
- Full suite before deploying (2026-12-18): 37 files, 787 tests, all passed.

## Reflection

- **Seekha:** Task ID wapas milta hai aur kaam peeche chalta rehta hai. Tool ko report banne tak rukna nahi parta.
- **Mushkil:** ChatGPT mein sign in par "This site can't be reached" aaya. Chrome ki doosri window mein "secure DNS" off karna para.
- **Aage:** Agla step 15, Events: server khud client ko bataye ke kuch hua, maslan "report tayyar ho gayi"
