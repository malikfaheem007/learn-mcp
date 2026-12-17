import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { forTenant, type Db } from "./db";
import {
  addUp,
  MAX_ORDERS,
  MAX_PAGES,
  readPage,
  recordProgress,
  saveReport,
  stopReport,
  yearScope,
  type PageTotals,
  type StoppedStatus,
} from "./sales-report";
import { resumeCompany, resumeTenant, TenantEnvelope, type TenantContext } from "./tenant";
import { logFailure } from "./tool-result";

// generate_sales_report (step 13): a Cloudflare Workflow that builds one
// company's sales report for one year, in the background.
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
export const ReportParams = z.strictObject({
  tenant: TenantEnvelope,
  reportId: z.uuid(),
  year: z.int().min(2000).max(2100),
});
export type ReportParams = z.infer<typeof ReportParams>;

// Six tries in all, waiting 10, 20, 40, 80 and 160 seconds: about five
// minutes, enough for a database that is waking up or briefly away. One try
// may take a minute; a query is stopped after 5 seconds anyway (src/db.ts).
const TRIES: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "1 minute" };

// What a step found. A final "no" (this person has left, this year has no
// orders) is a RESULT, not an error: an error is tried again, and trying again
// can't change these.
type Stopped = { ok: false; status: StoppedStatus; reason: string };
type Found<T> = { ok: true; value: T } | Stopped;
const found = <T>(value: T): Found<T> => ({ ok: true, value });
const stopped = (status: StoppedStatus, reason: string): Stopped => ({ ok: false, status, reason });

export const REPORT_REASONS = {
  starterLeft: "The person who started this report is no longer a member of your company, so it was not finished.",
  noOrders: "Your company has no orders in that year, so there is nothing to report.",
  tooManyOrders: `That year has more than ${MAX_ORDERS.toLocaleString("en-US")} orders, the most one report can cover.`,
  notBuilding: "This report was already stopped or finished, so it was not built again.",
  broken: "The report couldn't be built, even after several tries. Nothing was published. Start it again later.",
} as const;

export type ReportOutcome = { report_id: string; status: "awaiting_approval" | StoppedStatus };

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep): Promise<ReportOutcome> {
    // Only our own tool starts runs, but anyone with access to the Cloudflare
    // account could start one by hand, so the input is checked all the same.
    const parsed = ReportParams.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The run's parameters aren't in the expected format.");
    const params = parsed.data;

    try {
      const result = await this.build(params, step);
      if (result.ok) return { report_id: params.reportId, status: "awaiting_approval" };
      await this.stop(params, step, "record why it stopped", result);
      return { report_id: params.reportId, status: result.status };
    } catch (error) {
      // A step used up all its tries. The user's report must not stay
      // "building" for ever, so that is written down; then the error goes on,
      // and the run shows as errored in Cloudflare too.
      await this.stop(params, step, "record the failure", stopped("failed", REPORT_REASONS.broken));
      throw error;
    }
  }

  private async build(params: ReportParams, step: WorkflowStep): Promise<Found<null>> {
    const { reportId, year } = params;

    // Step 1. Idempotent: it counts, and writes the number of pages over
    // whatever an earlier try wrote.
    const scope = await step.do("check the year", TRIES, () =>
      this.asStarter(params, "check the year", async (db, ctx) => {
        const inYear = await yearScope(db, ctx.orgId, year);
        if (inYear.orders === 0) return stopped("failed", REPORT_REASONS.noOrders);
        if (inYear.orders > MAX_ORDERS) return stopped("failed", REPORT_REASONS.tooManyOrders);
        const building = await recordProgress(db, ctx.orgId, ctx.userId, reportId, 0, inYear.pages);
        return building ? found(inYear) : stopped("failed", REPORT_REASONS.notBuilding);
      }),
    );
    if (!scope.ok) return scope;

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
          const totals = await readPage(db, ctx.orgId, year, after, scope.value.lastOrderId);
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
    const totals = await step.do("compute totals", TRIES, async () => addUp(year, pages));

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

  // Runs one step's database work for the person who started the report, in one
  // transaction. The tenant context is rebuilt from the envelope every time
  // (src/tenant.ts): still a member? which database is the company's now? A run
  // can be hours old by then. The connection is opened and closed inside the
  // step, because one can't be kept from step to step.
  private asStarter<T>(params: ReportParams, name: string, work: (db: Db, ctx: TenantContext) => Promise<Found<T>>): Promise<Found<T>> {
    return this.safely(name, async () => {
      const ctx = await resumeTenant(this.env.DB, params.tenant);
      if (!ctx) return stopped("refused", REPORT_REASONS.starterLeft);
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
        const company = await resumeCompany(params.tenant);
        if (company) await forTenant(company, (db) => stopReport(db, company.orgId, params.reportId, why.status, why.reason), { write: true });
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
