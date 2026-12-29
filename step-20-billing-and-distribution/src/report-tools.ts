import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { confirmationArg, ConfirmationNeeded, confirmFirst } from "./confirm";
import { forTenant } from "./db";
import { MemberError, requireAdmin } from "./members";
import { describeReport, findReport, isWorking, periodOf, RUN_REASONS, statusOf, type RunState } from "./report-status";
import { APPROVAL_EVENT, type ApprovalEvent, type ReportParams } from "./report-workflow";
import { beginReport, MAX_ORDERS, monthCount, periodLabel, stopReport, yearPeriod, type Period } from "./sales-report";
import type { PlanId } from "./plans";
import { envelopeOf, isAdmin, type TenantContext } from "./tenant";
import { inSpan } from "./observability";
import { logFailure, toolError } from "./tool-result";
import { gateWork } from "./usage-gate";
import { checkWriteLimit } from "./user-state";

// The sales report tools (step 13). start_sales_report records the report in
// Neon and starts a run of the Workflow in src/report-workflow.ts, then answers
// straight away with the run ID; the run builds the report in the background.
// get_report_status says how far it is. approve_report, for admins, sends the
// event the run waits for before it publishes.
//
// Step 14 adds generate_sales_report (src/report-tasks.ts), the same report as
// an MCP task. These three tools stay, for clients without the Tasks extension,
// and startRun and runState below serve both.
//
// The run ID IS the report's ID in Neon. Every lookup goes to Neon first, in
// the caller's own company, and Cloudflare is only asked about a run once the
// company's own row has been found. So another company's run ID gets exactly
// the answer an unknown ID gets, and is never even looked up.

const FIRST_YEAR = 2000;

// A run that is still working, or waiting. A run that is complete while its
// report is unfinished has ended without writing down why: every way a run
// ends updates the report first.
const ALIVE = new Set(["queued", "running", "paused", "waiting", "waitingForPause", "unknown"]);

const alreadyExists = (error: unknown) => error instanceof Error && error.message.includes("(instance.already_exists)");

// Asks Cloudflare about the run with this ID. Never throws.
export async function runState(reportId: string): Promise<RunState> {
  let instance: WorkflowInstance;
  try {
    instance = await inSpan("workflow.get", { workflow: "sales-reports" }, () => env.SALES_REPORTS.get(reportId));
  } catch (error) {
    // get() throws for an ID with no run. It can also throw because Cloudflare
    // can't be reached, and the error doesn't say which reliably, so only a
    // "not found" in its message counts as missing.
    if (error instanceof Error && /not[ _]?found/i.test(error.message)) return "missing";
    logFailure("sales report run lookup", error);
    return "unknown";
  }
  try {
    const { status } = await inSpan("workflow.status", { workflow: "sales-reports" }, () => instance.status());
    return ALIVE.has(status) ? "alive" : "broken";
  } catch (error) {
    logFailure("sales report run status", error);
    return "unknown";
  }
}

export type Started = { reportId: string; outcome: "started" | "already_running" | "already_built" };

// Starts the run for a report row, or finds it already started. The row comes
// first and is committed, so a run always finds its report. If the run then
// can't be created, the row stays "building" with no run, and the next call
// starts it (create with the same ID is safe: Cloudflare refuses a second run).
// confirmed: the starter has already said yes to a long report (the two-call
// fallback in src/report-tasks.ts), so the run won't ask them again.
// plan: the plan the report was counted against (step 20), carried by the
// run so it can stop if the company's plan drops meanwhile.
export async function startRun(ctx: TenantContext, period: Period, options: { confirmed?: boolean; plan?: PlanId; charge?: { units: number; month: string } } = {}, retried = false): Promise<Started> {
  const { confirmed = false, plan, charge } = options;
  const begun = await forTenant(ctx, (db) => beginReport(db, ctx.orgId, ctx.userId, period), { write: true });
  if (begun.status === "awaiting_approval") {
    // Built, and its run should be waiting for approval. If the run has ended
    // instead, the report can never be published: close it and start anew.
    const run = await runState(begun.reportId);
    if (run === "alive" || run === "unknown" || retried) return { reportId: begun.reportId, outcome: "already_built" };
    await forTenant(ctx, (db) => stopReport(db, ctx.orgId, begun.reportId, "failed", RUN_REASONS.ended), { write: true });
    return startRun(ctx, period, options, true);
  }

  const params: ReportParams = {
    tenant: envelopeOf(ctx),
    reportId: begun.reportId,
    from: period.from,
    to: period.to,
    ...(confirmed ? { confirmed } : {}),
    ...(plan ? { plan } : {}),
    ...(charge ? { charge } : {}),
  };
  try {
    await inSpan("workflow.create", { workflow: "sales-reports", org: ctx.orgId }, () => env.SALES_REPORTS.create({ id: begun.reportId, params }));
    return { reportId: begun.reportId, outcome: "started" };
  } catch (error) {
    if (!alreadyExists(error)) throw error;
  }

  // The run exists. If it died without marking its report, mark it now, and
  // start a new report in its place (once).
  if ((await runState(begun.reportId)) !== "broken" || retried) return { reportId: begun.reportId, outcome: "already_running" };
  await forTenant(ctx, (db) => stopReport(db, ctx.orgId, begun.reportId, "failed", RUN_REASONS.broken), { write: true });
  return startRun(ctx, period, options, true);
}

export function registerReportTools(server: McpServer, ctx: TenantContext): void {
  // Checked per request, so a new year needs no deploy.
  const thisYear = new Date().getUTCFullYear();

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        `Starts building your company's sales report for one calendar year (January to December): total orders, units and revenue, every month, and the top 10 products and customers. ` +
        `Use it for a whole year's report meant to be shared with the company after an admin approves it ("the 2025 report for the board"). It shows no screen. For any other run of months, or to watch the report being built, use generate_sales_report. ` +
        `It answers straight away with a run_id, while the report is built in the background, which takes from a few seconds to a minute: when it returns, the report is NOT ready, so don't give any figures yet. Then call get_report_status with the run_id to follow it. ` +
        `Any member may start one. A finished report waits for an admin of the company to approve it before the whole company can see it. ` +
        `Calling it again for the same year while that report is unfinished returns the same run_id and starts nothing new. A year with more than ${MAX_ORDERS.toLocaleString("en-US")} orders can't be reported. ` +
        `Each month a report covers counts against the company plan's monthly report-months. If the report would use a quarter or more of them, the user confirms first: their app shows a form asking them to type the number of months, or, if it can't show forms, the first call starts nothing and returns a confirmation token. ` +
        `For a quick look at sales right now, use get_sales_summary instead.`,
      inputSchema: z.strictObject({
        year: z
          .int()
          .min(FIRST_YEAR)
          .max(thisYear)
          .describe(`The calendar year, for example ${thisYear - 1}. The current year gives the year so far.`),
        confirmation: confirmationArg,
      }),
      outputSchema: z.object({
        run_id: z.string().optional().describe("Pass this to get_report_status. Missing while it waits for confirmation."),
        year: z.number(),
        status: z
          .enum(["started", "already_running", "already_built", "confirmation_needed"])
          .describe("started: a new run began. already_running: this year's report was already being built, and this is its run. already_built: it is finished and waiting for an admin's approval. confirmation_needed: nothing started; the user must confirm how much of the plan it uses."),
        confirmation: ConfirmationNeeded,
      }),
      // It adds a report and changes nothing that exists: not destructive. The
      // same year again gives the same run: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ year, confirmation }, extra) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "start_sales_report");
      if (limited) return limited;
      try {
        // The plan (step 20): one report-month per month covered, refused
        // if there is no room, confirmed first if it is a large share.
        const period = yearPeriod(year);
        const months = monthCount(period);
        const gate = await gateWork(extra, ctx, confirmation, {
          tool: "start_sales_report",
          kind: "report_months",
          units: months,
          what: `Build the ${year} sales report, which covers ${months} month${months === 1 ? "" : "s"}.`,
          preview: { year, status: "confirmation_needed" },
        });
        if (!gate.go) return gate.result;
        const { reportId, outcome } = await startRun(ctx, period, { plan: gate.plan, charge: gate.charge }).catch(async (error: unknown) => {
          await gate.refund();
          throw error;
        });
        // Only a new run uses the plan; the same report again doesn't.
        if (outcome !== "started") await gate.refund();
        const text = {
          started: `The ${year} sales report has started, run ID ${reportId}. It is being built in the background and is NOT ready yet. Call get_report_status with this run_id in about 10 seconds.`,
          already_running: `The ${year} sales report was already being built, run ID ${reportId}, so nothing new was started. Call get_report_status with this run_id to see how far it is.`,
          already_built: `The ${year} sales report is already built, run ID ${reportId}, and is waiting for an admin of your company to approve it. get_report_status shows its summary.`,
        }[outcome];
        return { content: [{ type: "text", text }], structuredContent: { run_id: reportId, year, status: outcome } };
      } catch (error) {
        logFailure("start_sales_report", error);
        return toolError(
          "The report couldn't be started just now. Make the same call again in a moment: it carries on with the same report and never starts two. If it keeps failing, tell the user reports are unavailable right now.",
        );
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Check on a sales report",
      description:
        "Shows how far a sales report started with start_sales_report is: its status, the step it is at, any error, and, once it is built, a short summary (totals, best month, top 3 products and customers). Use it after starting a report, and whenever the user asks about one. Leave out run_id for the latest report the user started. " +
        "A report that isn't published yet is shown only to the person who started it and to the company's admins; a published one, to everyone in the company. " +
        "While status is building, tell the user the step and check again in about 10 seconds; after a few checks, stop and offer to look later. Never give figures before the summary is there. It changes nothing.",
      inputSchema: z.strictObject({
        run_id: z.uuid().optional().describe("The run_id from start_sales_report. Leave it out for your latest report."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        year: z.number().nullable().describe("The calendar year, or null for a report over other months (see period)."),
        period: z.object({ from: z.string(), to: z.string() }).describe("The months covered, YYYY-MM to YYYY-MM."),
        status: z
          .enum(["building", "awaiting_confirmation", "awaiting_approval", "published", "refused", "expired", "failed", "cancelled"])
          .describe(
            "building: still being built. awaiting_confirmation: longer than 12 months, waiting for its starter to confirm. awaiting_approval: built, waiting for an admin. published: approved, visible to the whole company. refused, expired, failed or cancelled: stopped; error says why.",
          ),
        current_step: z.string().describe("The step the run is at, in words."),
        pages_done: z.number().describe("Pages of up to 1,000 orders read so far."),
        pages_total: z.number().nullable().describe("Pages to read in all; null until the period's orders are counted."),
        error: z.string().nullable(),
        started_by_you: z.boolean(),
        started_at: z.string(),
        updated_at: z.string(),
        summary: z
          .object({
            totals: z.object({ orders: z.number(), units: z.number(), revenue: z.string(), customers: z.number(), products: z.number() }),
            best_month: z.object({ month: z.string(), revenue: z.string() }).nullable(),
            top_products: z.array(z.object({ product: z.string(), revenue: z.string(), share_percent: z.number() })),
            top_customers: z.array(z.object({ customer: z.string(), revenue: z.string(), share_percent: z.number() })),
          })
          .nullable()
          .describe("null until the report is built."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }) => {
      try {
        const row = await forTenant(ctx, (db) => findReport(db, ctx.orgId, ctx.userId, isAdmin(ctx), run_id ?? null));
        if (!row) {
          return toolError(
            run_id
              ? "There is no report with this ID that you can see in this company. Check the run_id, or leave it out to see your latest report. A colleague's report is shown only once it is published, or to admins."
              : "You haven't started any sales reports in this company. Start one with start_sales_report.",
          );
        }
        // Only a report that should be working needs Cloudflare's word.
        const status = statusOf(row, isWorking(row) ? await runState(row.report_id) : "alive");
        return { content: [{ type: "text", text: describeReport(status) }], structuredContent: status };
      } catch (error) {
        logFailure("get_report_status", error);
        return toolError("The report's progress couldn't be read just now. The report itself isn't affected. Make the same call again in a moment.");
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report (admins only)",
      description:
        "Admins only. Approves a finished sales report that is waiting for approval, so it is published to everyone in the company. Use it only when an admin of the company clearly asks to approve that report; show them its summary with get_report_status first. " +
        "It answers at once: the report is published a few seconds later, after the server checks again that the approver is still an admin and the person who started it is still a member. Call get_report_status with the run_id to confirm it was published; if it says refused, tell the user why. " +
        "Publishing can't be undone, so the user confirms it themselves: their app shows a form asking them to type PUBLISH, or, if it can't show forms, the first call returns a confirmation token and sends nothing until you call again with it. " +
        "Approving twice is safe. A report that is still being built can't be approved yet.",
      inputSchema: z.strictObject({
        run_id: z.uuid().describe("The run_id of the report, from start_sales_report or get_report_status."),
        confirmation: confirmationArg,
      }),
      outputSchema: z.object({
        run_id: z.string(),
        status: z
          .enum(["approval_sent", "already_published", "confirmation_needed"])
          .describe("approval_sent: the report will be published in a moment. already_published: it was published before; nothing was sent. confirmation_needed: nothing was sent; the user must confirm first."),
        confirmation: ConfirmationNeeded,
      }),
      // Publishing shows the report to more people and removes nothing: not
      // destructive. A second approval is ignored by the run: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id, confirmation }, extra) => {
      const limited = await checkWriteLimit(ctx, "approve_report");
      if (limited) return limited;
      try {
        // The role was read from the database for this request.
        requireAdmin(ctx, "approve sales reports");
        // The company's own row first: another company's run ID is never
        // looked up in Cloudflare, and gets the same answer as an unknown one.
        const row = await forTenant(ctx, (db) => findReport(db, ctx.orgId, ctx.userId, true, run_id));
        if (!row) {
          return toolError("There is no report with this ID in this company. Check the run_id with get_report_status.");
        }
        const label = periodLabel(periodOf(row));
        if (row.status === "published") {
          return {
            content: [{ type: "text", text: `The ${label} sales report ${run_id} is already published, so nothing was sent.` }],
            structuredContent: { run_id, status: "already_published" },
          };
        }
        if (row.status === "building" || row.status === "awaiting_confirmation") {
          return toolError(`The ${label} sales report ${run_id} is still being built, so it can't be approved yet. Check get_report_status and approve it once its status is awaiting_approval.`);
        }
        if (row.status !== "awaiting_approval") {
          const why = row.reason ? ` ${row.reason}` : "";
          return toolError(`The ${label} sales report ${run_id} was stopped (${row.status}), so it can't be approved.${why} Start a new report instead.`);
        }

        // A report waiting for approval whose run has ended can never be
        // published. Write that down, so it stops showing as waiting.
        const run = await runState(run_id);
        if (run === "broken" || run === "missing") {
          await forTenant(ctx, (db) => stopReport(db, ctx.orgId, run_id, "failed", RUN_REASONS.ended), { write: true });
          return toolError(RUN_REASONS.ended);
        }

        // Everything checks out: the user confirms the publication (step 16).
        const gate = await confirmFirst(extra, ctx, confirmation, {
          tool: "approve_report",
          what: `Publish the ${label} sales report ${run_id} to everyone in your company.`,
          word: "PUBLISH",
          preview: { run_id, status: "confirmation_needed" },
        });
        if (!gate.go) return gate.result;

        const approval: ApprovalEvent = { approver: envelopeOf(ctx) };
        await inSpan("workflow.send_event", { workflow: "sales-reports", event: APPROVAL_EVENT, org: ctx.orgId }, async () =>
          (await env.SALES_REPORTS.get(run_id)).sendEvent({ type: APPROVAL_EVENT, payload: approval }),
        );
        return {
          content: [
            {
              type: "text",
              text: `Approval sent for the ${label} sales report ${run_id}. It is published in a few seconds, once the server has checked again that you are still an admin and its starter is still a member. Call get_report_status with this run_id to confirm.`,
            },
          ],
          structuredContent: { run_id, status: "approval_sent" },
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        logFailure("approve_report", error);
        return toolError("The approval couldn't be sent just now, and the report isn't published. Make the same call again in a moment.");
      }
    },
  );
}
