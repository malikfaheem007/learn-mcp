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

(To fill in after testing in Claude and ChatGPT.)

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

(Three lines in my own words: what I learned, what was hard and how I got past
it, and what I will learn next on my own.)
