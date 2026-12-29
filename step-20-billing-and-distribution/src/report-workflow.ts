import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig, type WorkflowStepEvent } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { planEndedSince, refundWorkOnce } from "./billing";
import { forTenant, type Db } from "./db";
import { PLAN_IDS, PLANS } from "./plans";
import {
  addUp,
  askConfirmation,
  confirmReport,
  needsConfirmation,
  MAX_ORDERS,
  MAX_PAGES,
  Month,
  periodScope,
  publishReport,
  readPage,
  recordProgress,
  saveReport,
  stopReport,
  Period,
  type PageTotals,
  type StoppedStatus,
} from "./sales-report";
import { isAdmin, resumeAsService, resumeTenant, TenantEnvelope, type TenantContext } from "./tenant";
import { logFailure } from "./tool-result";

// The sales report Workflow (step 13): builds one company's sales report for a
// run of months in the background, waits for an admin to approve it
// (approve_report), and then publishes it to the company. start_sales_report
// starts it for a calendar year (step 13); generate_sales_report starts it for
// any 1 to 24 months, as an MCP task (step 14, src/report-tasks.ts).
//
// How a Workflow runs. Cloudflare calls run() and saves the result of every
// step.do. If the Worker crashes, is redeployed or sleeps, Cloudflare calls
// run() again FROM THE TOP, and each step that already finished gives back its
// saved result without running again. So:
//   - Everything that touches the outside world happens inside a step.
//   - What one step needs from another comes from its return value, never from
//     a variable a step changed.
//   - Code between steps may run many times, so it only does arithmetic and
//     decisions on saved results.
//
// A step can also run twice itself: it may finish its work and then lose its
// connection before Cloudflare hears about it. So each one is idempotent, and
// the comment above it says why.

// What a run is started with. Like a queue message (step 12) it carries the
// tenant envelope from the verified token, and no role: rights are looked up
// again whenever they matter.
// The period is checked as the tools check it (Period in src/sales-report.ts).
// confirmed: the starter already said yes to a long report (the two-call
// fallback of generate_sales_report), so the run doesn't ask again.
// plan: the company's plan when the report started (step 20). Optional, so
// runs started before plans existed still parse.
// charge: the report-months counted for this run and the month they were
// counted in (step 20), so a run that stops before its report is built can
// give them back. Absent for runs started before this existed.
const Charge = z.strictObject({ units: z.number().int().min(1).max(24), month: z.string().regex(/^\d{4}-\d{2}$/) });
export const ReportParams = z
  .strictObject({ tenant: TenantEnvelope, reportId: z.uuid(), from: Month, to: Month, confirmed: z.boolean().optional(), plan: z.enum(PLAN_IDS).optional(), charge: Charge.optional() })
  .refine((p) => Period.safeParse({ from: p.from, to: p.to }).success, "The period isn't 1 to 24 whole months.");
export type ReportParams = z.infer<typeof ReportParams>;

// The approval event (step 13, prompt 5). approve_report sends it with the
// approving admin's envelope: who approved, never what role they had, because
// the role is looked up again right before publishing.
export const APPROVAL_EVENT = "report-approval";
export const ApprovalEvent = z.strictObject({ approver: TenantEnvelope });
export type ApprovalEvent = z.infer<typeof ApprovalEvent>;

// The confirmation event (step 14). tasks/update sends it with the envelope of
// the person who answered, and their answer. The run checks that this is the
// person who started the report, and that they are still a member, before it
// reads a single order.
export const CONFIRM_EVENT = "report-confirmation";
export const ConfirmationEvent = z.strictObject({ responder: TenantEnvelope, confirmed: z.boolean() });
export type ConfirmationEvent = z.infer<typeof ConfirmationEvent>;

// A long report waits up to a day for its starter, in rounds of an hour. After
// each round it checks again that they are still a member, so a person removed
// while it waits has their report cancelled within the hour, not a day later.
export const CONFIRM_ROUND = "1 hour";
export const CONFIRM_ROUNDS = 24;

// How long a built report waits for an admin: a week, so a weekend or a
// holiday doesn't lose it. Then it expires, and a new one can be started.
export const APPROVAL_WAIT = "7 days";

// Six tries in all, waiting 10, 20, 40, 80 and 160 seconds: about five
// minutes, enough for a database that is waking up or briefly away. One try
// may take a minute; a query is stopped after 5 seconds anyway (src/db.ts).
const TRIES: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };

// What a step found. A final "no" (this person has left, the period has no
// orders) is a RESULT, not an error: an error is tried again, and trying again
// can't change these.
type Stopped = { ok: false; status: StoppedStatus; reason: string };
type Found<T> = { ok: true; value: T } | Stopped;
const found = <T>(value: T): Found<T> => ({ ok: true, value });
const stopped = (status: StoppedStatus, reason: string): Stopped => ({ ok: false, status, reason });

export const REPORT_REASONS = {
  starterLeft: "The person who started this report is no longer a member of your company, so it was not finished.",
  noOrders: "Your company has no orders in that period, so there is nothing to report.",
  tooManyOrders: `That period has more than ${MAX_ORDERS.toLocaleString("en-US")} orders, the most one report can cover.`,
  notBuilding: "This report was already stopped or finished, so it was not built again.",
  expired: "No admin of your company approved this report within 7 days, so it was not published. Start it again to build a fresh one.",
  approverLost: "The admin who approved this report is no longer an admin of your company, so it was not published. Start it again, and ask a current admin to approve it.",
  starterLeftBeforePublish: "The person who started this report is no longer a member of your company, so it was not published.",
  badApproval: "The approval didn't come from an admin of this company, so the report was not published.",
  notWaiting: "This report was no longer waiting for approval, so it was not published.",
  broken: "The report couldn't be built, even after several tries. Nothing was published. Start it again later.",
  // Step 14: confirming a long report, and cancelling it.
  declined: "You chose not to build this report, so it was cancelled and no orders were read.",
  noAnswer: "Nobody confirmed this report within 24 hours, so it was cancelled and no orders were read. Start it again to be asked again.",
  starterLeftWhileWaiting:
    "The person who started this report was removed from your company while it waited for their confirmation, so it was cancelled and no orders were read.",
  badAnswer: "The confirmation didn't come from the person who started this report in this company, so the report was cancelled and no orders were read.",
  cancelledByUser: "You cancelled this report before it was built.",
} as const;

// Step 20: the company's plan dropped while the report was being built (plan_ended).
export const planEndedReason = (now: keyof typeof PLANS): string =>
  `Your company's plan changed to ${PLANS[now].name} while this report was being built, and it was started on a larger plan, so it was stopped before it finished. Nothing was published. Ask an owner or admin to check the plan with get_my_plan.`;

export type ReportOutcome = { report_id: string; status: "published" | StoppedStatus };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    // Only our own tool starts runs, but anyone with access to the Cloudflare
    // account could start one by hand, so the input is checked all the same.
    const parsed = ReportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The run's parameters aren't in the expected format.");
    const params = parsed.data;

    // Every "no" ends the same way: written down, and returned. A run that
    // stops before its report is built produced nothing, so the company gets
    // its report-months back (step 20); once the report is built, the work
    // was done and they stay counted. builtReport is set from a saved step
    // result, so it is the same every time run() is called again.
    let builtReport = false;
    const end = async (why: Stopped): Promise<ReportOutcome> => {
      await this.stop(params, step, "record why it stopped", why);
      if (!builtReport) await this.giveBackUsage(params, step);
      return { report_id: params.reportId, status: why.status };
    };

    try {
      const built = await this.build(params, step);
      if (!built.ok) return await end(built);
      builtReport = true;

      // The report is saved and shown as "awaiting_approval". Now the run
      // waits for an admin. While it waits, the instance is asleep: Cloudflare
      // keeps its saved steps, it uses no CPU and doesn't count towards the
      // limit on runs at once, and a deploy or restart doesn't lose it. When
      // the event arrives, run() is called again from the top, every finished
      // step gives back its saved result, and it carries on from here.
      const approval = await this.waitForApproval(step);
      if (!approval.ok) return await end(approval);

      const published = await step.do("publish the report", TRIES, () => this.publish(params, approval.value));
      if (!published.ok) return await end(published);
      return { report_id: params.reportId, status: "published" };
    } catch (error) {
      // A step used up all its tries. The user's report must not stay
      // "building" for ever, so that is written down; then the error goes on,
      // and the run shows as errored in Cloudflare too.
      await this.stop(params, step, "record the failure", stopped("failed", REPORT_REASONS.broken));
      if (!builtReport) await this.giveBackUsage(params, step);
      throw error;
    }
  }

  private async build(params: ReportParams, step: WorkflowStep): Promise<Found<null>> {
    const { reportId } = params;
    const period: Period = { from: params.from, to: params.to };

    // Step 1. Idempotent: it counts, and writes the number of pages over
    // whatever an earlier try wrote.
    const scope = await step.do("count the orders", TRIES, () =>
      this.asStarter(params, "count the orders", async (db, ctx) => {
        const inPeriod = await periodScope(db, ctx.orgId, period);
        if (inPeriod.orders === 0) return stopped("failed", REPORT_REASONS.noOrders);
        if (inPeriod.orders > MAX_ORDERS) return stopped("failed", REPORT_REASONS.tooManyOrders);
        const building = await recordProgress(db, ctx.orgId, ctx.userId, reportId, 0, inPeriod.pages);
        return building ? found(inPeriod) : stopped("failed", REPORT_REASONS.notBuilding);
      }),
    );
    if (!scope.ok) return scope;

    // Step 14: a report longer than a year waits for its starter to say yes,
    // now that it knows how many orders that means, and before it reads any.
    if (needsConfirmation(period) && !params.confirmed) {
      const confirmed = await this.waitForConfirmation(params, step, scope.value.orders);
      if (!confirmed.ok) return confirmed;
    }

    // Step 2, once per page. Each page is a step of its own, so a failure on
    // page 7 repeats page 7 and not the six before it.
    //
    // Idempotent: the page is fixed by where the page before it ended and by
    // the last order ID from step 1, so a repeat reads the same orders. Its
    // totals are RETURNED, not added to a running total somewhere, so a repeat
    // can't count an order twice.
    const pages: PageTotals[] = [];
    let after = "0";
    for (let n = 1; ; n++) {
      // Can't happen unless orders are added with old IDs while this runs. A
      // run must still never grow without limit.
      if (n > MAX_PAGES + 1) return stopped("failed", REPORT_REASONS.tooManyOrders);
      const name = `read page ${n}`;
      const page = await step.do(name, TRIES, () =>
        this.asStarter(params, name, async (db, ctx) => {
          const totals = await readPage(db, ctx.orgId, period, after, scope.value.lastOrderId);
          const building = await recordProgress(db, ctx.orgId, ctx.userId, reportId, n, scope.value.pages);
          return building ? found(totals) : stopped("failed", REPORT_REASONS.notBuilding);
        }),
      );
      if (!page.ok) return page;
      pages.push(page.value);
      const { lastOrderId } = page.value;
      if (lastOrderId === null || lastOrderId === scope.value.lastOrderId) break;
      after = lastOrderId;
    }

    // Step 3. Idempotent: arithmetic on the saved pages, no database.
    const totals = await step.do("compute totals", TRIES, async () => addUp(period, pages));

    // Step 4. The one write that matters so far, so the starter's membership is
    // checked again just before it, as in every step here. Idempotent: it
    // updates the run's own row, and only while that is still "building". If an
    // earlier try already saved it, this one changes nothing and says so.
    return step.do("save the report", TRIES, () =>
      this.asStarter(params, "save the report", async (db, ctx) =>
        (await saveReport(db, ctx.orgId, ctx.userId, reportId, totals)) ? found(null) : stopped("failed", REPORT_REASONS.notBuilding),
      ),
    );
  }

  // Puts the report on hold and waits for its starter's answer, which
  // tasks/update sends as an event. While it waits the instance is asleep, as
  // for approval. Each round ends with an answer or after an hour; either way
  // a step then checks, in the database, right now, that the starter is still
  // a member (book lesson 20.14) and the report still waits.
  private async waitForConfirmation(params: ReportParams, step: WorkflowStep, orders: number): Promise<Found<null>> {
    // Idempotent: a repeat finds the report already on hold.
    const asked = await step.do("ask for confirmation", TRIES, () =>
      this.asStarter(params, "ask for confirmation", async (db, ctx) =>
        (await askConfirmation(db, ctx.orgId, ctx.userId, params.reportId, orders)) ? found(null) : stopped("failed", REPORT_REASONS.notBuilding),
      ),
    );
    if (!asked.ok) return asked;

    for (let round = 1; round <= CONFIRM_ROUNDS; round++) {
      let answer: WorkflowStepEvent<ConfirmationEvent> | null = null;
      try {
        answer = await step.waitForEvent<ConfirmationEvent>(`wait for confirmation ${round}`, { type: CONFIRM_EVENT, timeout: CONFIRM_ROUND });
      } catch {
        // waitForEvent throws when the round is over without an answer.
      }
      const name = answer ? "check the answer" : `check while waiting ${round}`;
      const checked = await step.do(name, TRIES, () => this.checkConfirmation(params, name, orders, answer?.payload ?? null));
      if (!checked.ok) return checked;
      if (checked.value === "confirmed") return found(null);
    }
    return stopped("cancelled", REPORT_REASONS.noAnswer);
  }

  // One check while waiting for confirmation. Not asStarter: a starter who has
  // left gets their own reason here, and the report is cancelled, not refused.
  //
  // Idempotent: confirmReport and askConfirmation set a status that a repeat
  // finds already set.
  private checkConfirmation(params: ReportParams, name: string, orders: number, payload: unknown): Promise<Found<"confirmed" | "waiting">> {
    return this.safely(name, async () => {
      const ctx = await resumeTenant(this.env.DB, params.tenant);
      if (!ctx) return stopped("cancelled", REPORT_REASONS.starterLeftWhileWaiting);
      return forTenant(
        ctx,
        async (db): Promise<Found<"confirmed" | "waiting">> => {
          if (payload === null) {
            // No answer yet. Still on hold (not cancelled meanwhile)? Then wait on.
            const waiting = await askConfirmation(db, ctx.orgId, ctx.userId, params.reportId, orders);
            return waiting ? found("waiting") : stopped("failed", REPORT_REASONS.notBuilding);
          }
          // Only tasks/update sends this event, but anyone with access to the
          // Cloudflare account could send one by hand, so it is checked like input.
          const answer = ConfirmationEvent.safeParse(payload);
          const fromStarter = answer.success && answer.data.responder.orgId === ctx.orgId && answer.data.responder.userId === ctx.userId;
          if (!answer.success || !fromStarter) return stopped("cancelled", REPORT_REASONS.badAnswer);
          if (!answer.data.confirmed) return stopped("cancelled", REPORT_REASONS.declined);
          return (await confirmReport(db, ctx.orgId, ctx.userId, params.reportId)) ? found("confirmed") : stopped("failed", REPORT_REASONS.notBuilding);
        },
        { write: true },
      );
    });
  }

  // Waits for approve_report's event. An event sent before the run got here is
  // kept by Cloudflare and counts too. Only the first one is used.
  private async waitForApproval(step: WorkflowStep): Promise<Found<ApprovalEvent>> {
    // Typed as what approve_report sends; checked below all the same.
    let event: WorkflowStepEvent<ApprovalEvent>;
    try {
      event = await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_WAIT });
    } catch {
      // waitForEvent throws when the time is up. Nothing was published.
      return stopped("expired", REPORT_REASONS.expired);
    }
    // Only approve_report sends this event, but anyone with access to the
    // Cloudflare account could send one by hand, so it is checked like input.
    const parsed = ApprovalEvent.safeParse(event.payload);
    return parsed.success ? found(parsed.data) : stopped("refused", REPORT_REASONS.badApproval);
  }

  // Publishes the report, after checking both people's rights again, in the
  // database, right before the write: the approval may be days old, and either
  // person may have been removed or demoted since (book lesson 20.14).
  //
  // Idempotent: it changes the report only while it is awaiting approval, and a
  // repeat after it was published for the same admin counts as done.
  private publish(params: ReportParams, { approver }: ApprovalEvent): Promise<Found<null>> {
    const name = "publish the report";
    return this.safely(name, async () => {
      if (approver.orgId !== params.tenant.orgId) return stopped("refused", REPORT_REASONS.badApproval);
      const admin = await resumeTenant(this.env.DB, approver);
      if (!admin || !isAdmin(admin)) return stopped("refused", REPORT_REASONS.approverLost);
      if (!(await resumeTenant(this.env.DB, params.tenant))) return stopped("refused", REPORT_REASONS.starterLeftBeforePublish);
      const done = await forTenant(admin, (db) => publishReport(db, admin.orgId, params.reportId, admin.userId), { write: true });
      return done ? found(null) : stopped("failed", REPORT_REASONS.notWaiting);
    });
  }

  // Runs one step's database work for the person who started the report, in one
  // transaction. The tenant context is rebuilt from the envelope every time
  // (src/tenant.ts): still a member? which database is the company's now? A run
  // can be hours old by then. The connection is opened and closed inside the
  // step, because one can't be kept from step to step.
  private asStarter<T>(params: ReportParams, name: string, work: (db: Db, ctx: TenantContext) => Promise<Found<T>>): Promise<Found<T>> {
    return this.safely(name, async () => {
      const ctx = await resumeTenant(this.env.DB, params.tenant);
      if (!ctx) return stopped("refused", REPORT_REASONS.starterLeft);
      // Step 20: still on the plan the report started under?
      const droppedTo = await planEndedSince(ctx, params.plan);
      if (droppedTo) return stopped("cancelled", planEndedReason(droppedTo));
      return forTenant(ctx, (db) => work(db, ctx), { write: true });
    });
  }

  // Writes down that the report was stopped, and why. This is the server's own
  // bookkeeping, not work for a person, so it needs no one's rights: the person
  // may be exactly who has left. Idempotent: only an unfinished report is
  // changed, so a repeat finds nothing to do.
  private async stop(params: ReportParams, step: WorkflowStep, name: string, why: Stopped): Promise<void> {
    await step.do(name, TRIES, () =>
      this.safely(name, async () => {
        // A service identity (src/tenant.ts): it acts for nobody.
        const company = await resumeAsService("report-stop", params.tenant);
        if (company) await forTenant(company, (db) => stopReport(db, company.orgId, params.reportId, why.status, why.reason), { write: true });
        console.log(JSON.stringify({ event: "report.stopped", actor: company?.actor, org: company?.orgId, report: params.reportId, status: why.status }));
        return null;
      }),
    );
  }

  // Gives back the report-months this run was charged (step 20). Idempotent:
  // the usage object refunds each report ID at most once, so a step that runs
  // twice gives them back once. A service identity: it acts for nobody.
  private async giveBackUsage(params: ReportParams, step: WorkflowStep): Promise<void> {
    const charge = params.charge;
    if (!charge) return;
    await step.do("give back the report-months", TRIES, () =>
      this.safely("give back the report-months", async () => {
        const refunded = await refundWorkOnce({ orgId: params.tenant.orgId }, params.reportId, "report_months", charge);
        console.log(JSON.stringify({ event: "report.usage_refunded", actor: "service:report-stop", org: params.tenant.orgId, report: params.reportId, units: charge.units, refunded }));
        return null;
      }),
    );
  }

  // Cloudflare stores a failed step's error and shows it in its dashboard. A
  // database error can quote a customer's data, so only its kind is logged
  // (logFailure) and a plain sentence is passed on. The step is then tried
  // again.
  private async safely<T>(name: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      logFailure(`report step "${name}"`, error);
      throw new Error(`The step "${name}" couldn't reach the company's data.`);
    }
  }
}
