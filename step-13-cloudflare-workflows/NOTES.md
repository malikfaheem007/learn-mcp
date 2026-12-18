# Step 13 notes: Cloudflare Workflows

**Live server:** https://learn-mcp-step-13.learn-mcp-cd0.workers.dev/mcp

Like step 12, this step runs in the second Cloudflare account and the
`learn-mcp-2` Neon project (branch `step-13`), because the first ones are full
and their servers stay live for grading.

## What step 13 adds

- **The `generate_sales_report` Workflow** (`SalesReportWorkflow`, deployed as
  `learn-mcp-step-13-sales-report`) builds one company's sales report for one
  calendar year in the background, waits for an admin to approve it, then
  publishes it to the company.
- **`start_sales_report`** records the report in Neon, starts a run whose ID is
  the report's ID, and answers straight away with that run ID. Any member may
  start one. Asking again for the same year gives the same run.
- **`get_report_status`** shows the status, the step it is at, any error and,
  once built, a short summary (totals, best month, top 3 products and
  customers).
- **`approve_report`** (admins only) sends the approval event the run waits for.

## The steps, and why each is safe to run twice

| Step | What it does | Run twice |
| --- | --- | --- |
| `check the year` | Counts the year's orders and fixes the last order ID | It only reads, and writes the page count over itself |
| `read page N` | Adds up 1,000 orders by month, product and customer | The page is fixed by the last ID, and its totals are returned, not added to a running total |
| `compute totals` | Adds the pages together in whole cents | Arithmetic only |
| `save the report` | Writes the report to Neon as `awaiting_approval` | Only a report still `building` is changed |
| `wait for approval` | `step.waitForEvent`, for up to 7 days | Only the first event counts |
| `publish the report` | Checks both people again, then publishes | Only a report `awaiting_approval` is changed |

## While it waits

The run sleeps: it uses no CPU, doesn't count towards the limit on runs at
once, and a deploy doesn't lose it. When the approval arrives, `run()` starts
again from the top, each finished step gives back its saved result, and it goes
on to publish. With no approval in 7 days it ends as `expired`.

## Authority at run time

Right before publishing, the run checks in the sign-in database that the
approver is still an admin of the company and the person who started it is
still a member. If not, the report ends as `refused` with a reason, and nothing
is published (`test/report-workflow.test.ts`, "approval and publishing").

## Watching the runs with cf

```
npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report
npx cf workflows instances get <run id> --workflow-name learn-mcp-step-13-sales-report
```

`get` shows each step with its attempts, so a step that failed and was tried
again shows up there. The retry itself is tested in
`test/report-workflow.test.ts` ("counts nothing twice when pages and the save
fail and are tried again").

## Free plan

10 ms of CPU per step, 1,024 steps per run, 3,000 steps a day, and finished
runs are kept for 3 days. The report itself stays in Neon, so it outlives the
run.

## Reflection

- **Seekha:** Steps ka nateeja save hota hai, is liye crash ke baad kaam wahin se chalta hai.
- **Mushkil:** Chrome ki "secure DNS" setting dhoondna, Claude nay hl kerwa dia tha
- **Aage:** Step 14 ke Tasks, jo isi Workflow ko istemal karenge
