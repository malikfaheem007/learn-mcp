// The plans Stockroom sells (step 20, NOTES.md "Designing the plans"): what
// each costs and how much of each kind of work it allows in a calendar month
// (UTC). The prices are in US dollars, because Stockroom sells abroad.
//
// Only this file says what a plan allows. The database says which plan each
// company is on (billing_accounts), and only the Stripe webhook changes that.
// Stripe holds the prices too: scripts/stripe-setup.ts creates them from this
// list, and Checkout finds each one by its lookup key.

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

// Smallest to largest. A company whose plan drops below the one queued work
// started under no longer has that plan (prompt 5: plan_ended).
export const PLAN_RANK: Readonly<Record<PlanId, number>> = { free: 0, pro: 1, team: 2 };

// The plans a company can buy. Free is what every company starts on.
export const PAID_PLAN_IDS = ["pro", "team"] as const;
export type PaidPlanId = (typeof PAID_PLAN_IDS)[number];

// What is counted each month (prompt 4 counts them):
// - calls: every tool call, except get_my_plan;
// - report_months: one per month a sales report covers, so a 12-month report
//   uses 12;
// - import_rows: one per row of a bulk import.
export interface Limits {
  readonly calls: number;
  readonly report_months: number;
  readonly import_rows: number;
}

export interface Plan {
  readonly id: PlanId;
  readonly name: string;
  readonly usdPerMonth: number;
  readonly limits: Limits;
  // Stripe's lookup key for the monthly price; Free has none.
  readonly lookupKey: string | null;
}

export const PLANS: Readonly<Record<PlanId, Plan>> = {
  free: { id: "free", name: "Free", usdPerMonth: 0, limits: { calls: 500, report_months: 0, import_rows: 200 }, lookupKey: null },
  pro: { id: "pro", name: "Pro", usdPerMonth: 29, limits: { calls: 10_000, report_months: 24, import_rows: 5_000 }, lookupKey: "stockroom_pro_monthly" },
  team: { id: "team", name: "Team", usdPerMonth: 99, limits: { calls: 30_000, report_months: 120, import_rows: 50_000 }, lookupKey: "stockroom_team_monthly" },
};

// The plan a Stripe price stands for, or null for a price that isn't ours.
export function planOfLookupKey(lookupKey: unknown): PaidPlanId | null {
  for (const id of PAID_PLAN_IDS) if (PLANS[id].lookupKey === lookupKey) return id;
  return null;
}

// The Stripe subscription statuses that keep a paid plan. past_due keeps it
// while Stripe retries the card (its own grace period); every other status
// (canceled, unpaid, incomplete, incomplete_expired, paused) means Free.
export const PAID_STATUSES: ReadonlySet<string> = new Set(["active", "trialing", "past_due"]);

// One line per plan, for the plans page and tool texts.
export const describePlan = (plan: Plan): string =>
  `${plan.name} (${plan.usdPerMonth === 0 ? "free" : `$${plan.usdPerMonth} a month`}): ${plan.limits.calls.toLocaleString("en-US")} tool calls, ` +
  `${plan.limits.report_months === 0 ? "no sales reports" : `${plan.limits.report_months} report-months`} and ` +
  `${plan.limits.import_rows.toLocaleString("en-US")} imported rows a month`;
