import { DurableObject, env, exports } from "cloudflare:workers";
import { PLAN_IDS, PLANS, type Limits, type PlanId } from "./plans";
import { tenantObjectName, type TenantContext } from "./tenant";

// A company's monthly usage (step 20): one CompanyUsage Durable Object per
// company, named org:<orgId> from the verified company (tenantObjectName),
// never from tool input.
//
// Why a Durable Object: every call for one company reaches this one object,
// which runs one thing at a time, so "is there room? then count it" happens
// as a single step. Twenty calls at once can't all see the last free slot.
// KV could be a minute stale; Neon would take a write on every tool call.
//
// What it holds: the count per calendar month (UTC) and kind, and a copy of
// the company's plan. Neon (billing_accounts) is the plan's source of truth:
// the Stripe webhook pushes every change here at once (setPlan), and a copy
// older than PLAN_FRESH_MS is read again from Neon, in case a push was lost.

export type UsageKind = keyof Limits;
export const USAGE_KINDS: readonly UsageKind[] = ["calls", "report_months", "import_rows"];

// How long a copy of the plan is trusted before Neon is read again.
const PLAN_FRESH_MS = 10 * 60 * 1000;

// Months of counts to keep; older rows are deleted as months go by.
const MONTHS_KEPT = 13;

// The calendar month (UTC) a time falls in, as YYYY-MM.
export const usageMonth = (now = Date.now()): string => new Date(now).toISOString().slice(0, 7);

// The first day of the next month (UTC), when the counts start again.
export function resetsOn(now = Date.now()): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
}

// The plan of a company with no billing record. "free" when deployed; the
// tests set "team" (vitest.config.ts) so that only the billing tests meet
// Free's limits.
export function defaultPlan(): PlanId {
  const value = env.DEFAULT_PLAN as string;
  return (PLAN_IDS as readonly string[]).includes(value) ? (value as PlanId) : "free";
}

export type Spend =
  | { status: "ok"; plan: PlanId; used: number; limit: number }
  | { status: "limit"; plan: PlanId; used: number; limit: number }
  | { status: "plan_unknown" };

export interface UsageSnapshot {
  plan: PlanId | null;
  month: string;
  used: Record<UsageKind, number>;
}

export class CompanyUsage extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const sql = this.ctx.storage.sql;
      sql.exec(`CREATE TABLE IF NOT EXISTS usage (
        month TEXT NOT NULL, kind TEXT NOT NULL, used INTEGER NOT NULL,
        PRIMARY KEY (month, kind))`);
      // At most one row (id 1): the copy of the plan, when it was read, and
      // the creation time of the Stripe event behind it (0 if none).
      sql.exec(`CREATE TABLE IF NOT EXISTS plan (
        id INTEGER PRIMARY KEY CHECK (id = 1), plan TEXT NOT NULL,
        checked_at INTEGER NOT NULL, event_at INTEGER NOT NULL)`);
      // Work whose units were given back (refundOnce), so a step that runs
      // twice gives them back once.
      sql.exec(`CREATE TABLE IF NOT EXISTS refunds (
        id TEXT PRIMARY KEY, refunded_at INTEGER NOT NULL)`);
    });
  }

  // The plan's copy, if it is fresh enough to trust.
  private freshPlan(now: number): PlanId | null {
    const row = this.ctx.storage.sql.exec<{ plan: string; checked_at: number }>("SELECT plan, checked_at FROM plan WHERE id = 1").toArray()[0];
    if (!row || now - row.checked_at > PLAN_FRESH_MS) return null;
    return (PLAN_IDS as readonly string[]).includes(row.plan) ? (row.plan as PlanId) : null;
  }

  private usedIn(month: string, kind: UsageKind): number {
    const row = this.ctx.storage.sql.exec<{ used: number }>("SELECT used FROM usage WHERE month = ? AND kind = ?", month, kind).toArray()[0];
    return row?.used ?? 0;
  }

  // Counts `units` of `kind` if the plan has room, in one step: there is no
  // await between the check and the write, so no other call can slip in.
  // A spend that would pass the limit counts nothing.
  spend(kind: UsageKind, units: number, now: number = Date.now()): Spend {
    const plan = this.freshPlan(now);
    if (!plan) return { status: "plan_unknown" };
    const month = usageMonth(now);
    const limit = PLANS[plan].limits[kind];
    const used = this.usedIn(month, kind);
    if (used + units > limit) return { status: "limit", plan, used, limit };
    this.ctx.storage.sql.exec(
      "INSERT INTO usage (month, kind, used) VALUES (?, ?, ?) ON CONFLICT (month, kind) DO UPDATE SET used = used + excluded.used",
      month,
      kind,
      units,
    );
    return { status: "ok", plan, used: used + units, limit };
  }

  // Gives back units counted for work that then didn't start (a report that
  // was already running, say). Never below zero.
  refund(kind: UsageKind, units: number, month: string): void {
    this.ctx.storage.sql.exec("UPDATE usage SET used = max(0, used - ?) WHERE month = ? AND kind = ?", units, month, kind);
  }

  // Gives back the units of one piece of work (a report's ID) at most once:
  // a Workflow step may run twice, and must not refund twice. Returns whether
  // this call gave them back.
  refundOnce(id: string, kind: UsageKind, units: number, month: string, now: number = Date.now()): boolean {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM refunds WHERE id = ?", id).toArray().length > 0) return false;
    sql.exec("INSERT INTO refunds (id, refunded_at) VALUES (?, ?)", id, now);
    this.refund(kind, units, month);
    return true;
  }

  // A new copy of the plan. eventAt is the creation time (ms) of the Stripe
  // event behind it, 0 for a plain read from Neon: a copy from an older event
  // never replaces one from a newer event.
  setPlan(plan: PlanId, eventAt: number, now: number = Date.now()): void {
    const row = this.ctx.storage.sql.exec<{ event_at: number }>("SELECT event_at FROM plan WHERE id = 1").toArray()[0];
    if (row && eventAt < row.event_at) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO plan (id, plan, checked_at, event_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET plan = excluded.plan, checked_at = excluded.checked_at, event_at = excluded.event_at",
      plan,
      now,
      eventAt,
    );
    // Old months are of no use to anyone: keep about a year.
    const cutoff = new Date(now);
    cutoff.setUTCMonth(cutoff.getUTCMonth() - MONTHS_KEPT);
    this.ctx.storage.sql.exec("DELETE FROM usage WHERE month < ?", usageMonth(cutoff.getTime()));
    this.ctx.storage.sql.exec("DELETE FROM refunds WHERE refunded_at < ?", cutoff.getTime());
  }

  snapshot(now: number = Date.now()): UsageSnapshot {
    const month = usageMonth(now);
    const used = Object.fromEntries(USAGE_KINDS.map((k) => [k, this.usedIn(month, k)])) as Record<UsageKind, number>;
    return { plan: this.freshPlan(now), month, used };
  }
}

export function companyUsageOf(ctx: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return exports.CompanyUsage.getByName(tenantObjectName(ctx, "company"));
}

// ------------------------------------------------------ the limit message

// The fixed words a plan-limit refusal starts with, so the audit log and the
// logs can tell it from other errors (src/call-guard.ts).
export const PLAN_LIMIT = "Plan limit reached (402)";

const KIND_WORDS: Record<UsageKind, string> = { calls: "tool calls", report_months: "report-months", import_rows: "imported rows" };

// "off" for a listing that may not point to upgrades (BILLING_LINKS in
// cloudflare.config.ts, OpenAI's plugin guidelines 5.1). The limits are the
// same either way; only the way out of them is left unsaid.
export const billingLinksOn = (): boolean => (env.BILLING_LINKS as string) !== "off";

// A clear, recoverable refusal: what ran out, when it comes back, and a link
// that opens OUTSIDE the chat. Every member gets the public plans page;
// owners and admins are also told they can ask for an upgrade, which gives
// them a Checkout link of their own (upgrade_plan). No checkout is created
// here, so a company at its limit can't make Stripe sessions by the dozen.
// With billing links off, it only says what the plan allows, with no link
// and no word about upgrading: explaining that something isn't available on
// the current plan is allowed, promoting an upgrade isn't.
export function limitMessage(
  ctx: Pick<TenantContext, "role">,
  kind: UsageKind,
  spend: { plan: PlanId; used: number; limit: number },
  units = 1,
  links = billingLinksOn(),
): string {
  const plan = PLANS[spend.plan];
  const what = KIND_WORDS[kind];
  const needs = units > 1 ? ` This needs ${units.toLocaleString("en-US")}, and ${Math.max(0, spend.limit - spend.used).toLocaleString("en-US")} are left.` : "";
  const head =
    spend.limit === 0
      ? `${PLAN_LIMIT}: the ${plan.name} plan includes no ${what}.`
      : `${PLAN_LIMIT}: your company has used ${spend.used.toLocaleString("en-US")} of its ${spend.limit.toLocaleString("en-US")} ${what} this month on the ${plan.name} plan.${needs} The count starts again on ${resetsOn()} (UTC).`;
  if (!links) return `${head} That is all the ${plan.name} plan allows. Nothing was done. get_my_plan shows the plan and usage.`;
  const plansPage = `${env.BETTER_AUTH_URL}/plans`;
  const how =
    ctx.role === "owner" || ctx.role === "admin"
      ? ` To get more, the user can upgrade: show them the plans at ${plansPage} (it opens in their browser), and if they want to, call upgrade_plan.`
      : ` To get more, an owner or admin of the company can upgrade; the plans are at ${plansPage} (it opens in their browser).`;
  return `${head}${how} Nothing was done. get_my_plan shows the plan and usage.`;
}
