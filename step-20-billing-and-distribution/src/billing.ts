import { env } from "cloudflare:workers";
import { z } from "zod";
import { companyUsageOf, defaultPlan, usageMonth, type Spend, type UsageKind } from "./company-usage";
import { billingCompanyOf, forBilling, type Db } from "./db";
import { requireAdmin } from "./members";
import { PAID_STATUSES, PLAN_RANK, planOfLookupKey, PLANS, type PaidPlanId, type PlanId } from "./plans";
import { createCheckoutSession, isFromStripe, StripeError } from "./stripe";
import { serviceActor, type TenantContext } from "./tenant";
import { logFailure } from "./tool-result";

// Billing (step 20): which plan a company is on, starting a checkout, and the
// Stripe webhook that changes the plan once a payment goes through.
//
// The plan changes in ONE place: applyStripeEvent, below, after Stripe has
// signed the event. Nothing a user or a model sends can change it: the
// upgrade_plan tool only creates a Checkout link, and the person pays on
// Stripe's own page, outside the chat (book lesson 17.9).

// A refusal the user can act on (already on that plan, and the like).
export class BillingError extends Error {}

export interface BillingAccount {
  readonly plan: PlanId;
  readonly status: string;
  readonly stripe_customer_id: string | null;
  readonly stripe_subscription_id: string | null;
  readonly current_period_end: string | null;
  readonly last_event_at: Date | null;
}

const FREE: BillingAccount = {
  plan: "free",
  status: "none",
  stripe_customer_id: null,
  stripe_subscription_id: null,
  current_period_end: null,
  last_event_at: null,
};

async function accountOf(db: Db, orgId: string, { lock = false } = {}): Promise<BillingAccount> {
  const { rows } = await db.query<BillingAccount>(
    `SELECT plan, status, stripe_customer_id, stripe_subscription_id, current_period_end::text, last_event_at
       FROM billing_accounts WHERE org_id = $1${lock ? " FOR UPDATE" : ""}`,
    [orgId],
  );
  return rows[0] ?? FREE;
}

// The caller's company's plan, as the database has it now. No row: Free.
export async function readPlan(ctx: Pick<TenantContext, "orgId">): Promise<BillingAccount> {
  return forBilling({ orgId: ctx.orgId }, (db) => accountOf(db, ctx.orgId));
}

// ------------------------------------------------------- the plan's copy

// The plan from Neon, copied into the company's object. Used when the copy
// is missing or old, and by get_my_plan, which always shows Neon's answer.
// A company that has never paid (no Stripe status) is on the default plan,
// Free when deployed (src/company-usage.ts).
export async function refreshPlan(ctx: Pick<TenantContext, "orgId">): Promise<{ plan: PlanId; account: BillingAccount }> {
  const account = await readPlan(ctx);
  const plan = account.status === "none" ? defaultPlan() : account.plan;
  await companyUsageOf(ctx).setPlan(plan, account.last_event_at ? account.last_event_at.getTime() : 0);
  return { plan, account };
}

// Queued work (a report run, an import's queue messages) carries the plan it
// started under. Each run-time check asks this: has the company dropped to a
// smaller plan since, say because its subscription was cancelled? Then the
// work stops (plan_ended) instead of finishing on a plan the company no
// longer has. Read from Neon, the record, not the object's copy. Work queued
// before plans existed carries no plan and is never stopped for this.
export async function planEndedSince(ctx: Pick<TenantContext, "orgId">, startedOn: PlanId | undefined): Promise<PlanId | null> {
  if (!startedOn) return null;
  const { plan } = await refreshPlan(ctx);
  return PLAN_RANK[plan] < PLAN_RANK[startedOn] ? plan : null;
}

// Counts usage for the caller's company, reading the plan from Neon first if
// the object's copy is missing or old.
export async function spendUsage(ctx: Pick<TenantContext, "orgId">, kind: UsageKind, units: number): Promise<Spend> {
  const usage = companyUsageOf(ctx);
  const first = await usage.spend(kind, units);
  if (first.status !== "plan_unknown") return first;
  await refreshPlan(ctx);
  return usage.spend(kind, units);
}

// --------------------------------------------------------- starting a checkout

export interface StartedCheckout {
  readonly plan: PaidPlanId;
  readonly url: string;
}

// A Checkout link for the caller's company, for an owner or admin only.
// The session is created on the server and recorded against this company
// BEFORE the link is handed out, so every link anyone can pay through is one
// the webhook can trace back to exactly one company.
export async function startCheckout(ctx: TenantContext, plan: PaidPlanId): Promise<StartedCheckout> {
  requireAdmin(ctx, "change your company's plan");
  const account = await readPlan(ctx);
  const paying = account.plan !== "free" && PAID_STATUSES.has(account.status);
  if (paying && account.plan === plan) throw new BillingError(`Your company is already on ${PLANS[plan].name}. Nothing to change.`);
  if (paying) {
    // Moving between paid plans would need Stripe's billing portal, which
    // this version doesn't have; a second Checkout would bill twice.
    throw new BillingError(
      `Your company is on ${PLANS[account.plan].name}. Moving between paid plans isn't available from the chat yet: ask your Stockroom contact to change it.`,
    );
  }
  const session = await createCheckoutSession({
    plan,
    customer: account.stripe_customer_id,
    successUrl: `${env.BETTER_AUTH_URL}/billing/done`,
    cancelUrl: `${env.BETTER_AUTH_URL}/billing/cancelled`,
  });
  await forBilling(
    { orgId: ctx.orgId },
    async (db) => {
      // The account row exists from the first checkout on, so the webhook
      // always has a row to lock while it decides.
      await db.query("INSERT INTO billing_accounts (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING", [ctx.orgId]);
      await db.query("INSERT INTO billing_checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, $3, $4)", [
        session.id,
        ctx.orgId,
        plan,
        ctx.userId,
      ]);
    },
    { write: true },
  );
  return { plan, url: session.url };
}

// ------------------------------------------------------------- the webhook

// What the webhook reads from an event. Everything else Stripe sends is
// ignored, metadata included: the company comes from our own records.
const StripeEvent = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]{1,100}$/),
  type: z.string().max(100),
  created: z.number().int().positive(),
  livemode: z.boolean(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
type StripeEvent = z.infer<typeof StripeEvent>;

const CheckoutCompleted = z.object({
  id: z.string().regex(/^cs_[A-Za-z0-9_]{1,200}$/),
  status: z.string().nullish(),
  payment_status: z.string().nullish(),
  customer: z.string().regex(/^cus_[A-Za-z0-9]{1,100}$/).nullish(),
  subscription: z.string().regex(/^sub_[A-Za-z0-9]{1,100}$/).nullish(),
});

const SubscriptionItem = z.object({
  price: z.object({ lookup_key: z.string().nullish() }).nullish(),
  // Newer API versions keep the period on each item.
  current_period_end: z.number().int().nullish(),
});
const Subscription = z.object({
  id: z.string().regex(/^sub_[A-Za-z0-9]{1,100}$/),
  status: z.string().regex(/^[a-z_]{1,30}$/),
  customer: z.string().regex(/^cus_[A-Za-z0-9]{1,100}$/).nullish(),
  // Older API versions keep it on the subscription.
  current_period_end: z.number().int().nullish(),
  items: z.object({ data: z.array(SubscriptionItem) }).nullish(),
});

const HANDLED = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"] as const;
type Handled = (typeof HANDLED)[number];
const isHandled = (type: string): type is Handled => (HANDLED as readonly string[]).includes(type);

export type WebhookOutcome =
  | "applied" // the plan or its status changed
  | "duplicate" // this event was handled before
  | "stale" // older than the change already applied
  | "not_paid" // a checkout that ended without payment
  | "other_subscription" // about a subscription the company no longer uses
  | "unknown_session" // not a session this server made
  | "ignored_type" // an event type the server doesn't use
  | "ignored_live"; // a live-mode event: this server is test mode only

const secondsToIso = (seconds: number | null | undefined): string | null => (seconds ? new Date(seconds * 1000).toISOString() : null);

// The new state of the account, or why the event changes nothing.
interface Change {
  plan: PlanId;
  status: string;
  customer: string | null;
  subscription: string | null;
  periodEnd: string | null;
}

async function decide(
  db: Db,
  event: StripeEvent & { type: Handled },
  account: BillingAccount,
): Promise<{ outcome: Exclude<WebhookOutcome, "duplicate" | "unknown_session" | "ignored_type" | "ignored_live">; change?: Change }> {
  const created = new Date(event.created * 1000);
  // Stripe doesn't promise any order. An event older than the last one
  // applied is late, and applying it would undo a newer change.
  if (account.last_event_at && created < account.last_event_at) return { outcome: "stale" };

  if (event.type === "checkout.session.completed") {
    const session = CheckoutCompleted.parse(event.data.object);
    if (session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status ?? "")) return { outcome: "not_paid" };
    // The plan is the one this server recorded when it made the session,
    // never one the event names.
    const { rows } = await db.query<{ plan: PaidPlanId }>("SELECT plan FROM billing_checkout_sessions WHERE session_id = $1", [session.id]);
    const plan = rows[0]?.plan;
    if (!plan) return { outcome: "not_paid" };
    return {
      outcome: "applied",
      change: { plan, status: "active", customer: session.customer ?? account.stripe_customer_id, subscription: session.subscription ?? null, periodEnd: account.current_period_end },
    };
  }

  const subscription = Subscription.parse(event.data.object);
  // A company that has since started a new subscription ignores events about
  // its old one (an old cancellation must not end the new plan).
  if (account.stripe_subscription_id && account.stripe_subscription_id !== subscription.id) return { outcome: "other_subscription" };
  const item = subscription.items?.data[0];
  const periodEnd = secondsToIso(item?.current_period_end ?? subscription.current_period_end);
  if (event.type === "customer.subscription.deleted") {
    return { outcome: "applied", change: { plan: "free", status: "canceled", customer: subscription.customer ?? null, subscription: subscription.id, periodEnd } };
  }
  const paidPlan = planOfLookupKey(item?.price?.lookup_key) ?? (account.plan === "free" ? null : account.plan);
  const plan: PlanId = PAID_STATUSES.has(subscription.status) && paidPlan ? paidPlan : "free";
  return { outcome: "applied", change: { plan, status: subscription.status, customer: subscription.customer ?? null, subscription: subscription.id, periodEnd } };
}

// Applies one event Stripe signed. Exported for the tests; the route below
// checks the signature first.
export async function applyStripeEvent(event: StripeEvent): Promise<{ outcome: WebhookOutcome; orgId: string | null }> {
  if (!isHandled(event.type)) return { outcome: "ignored_type", orgId: null };
  if (event.livemode) return { outcome: "ignored_live", orgId: null };
  const handled = event as StripeEvent & { type: Handled };

  // 1. Which company: only through our own record of the session (or the
  //    subscription it started), read with the narrow lookup (src/db.ts).
  const object = handled.data.object;
  const orgId =
    handled.type === "checkout.session.completed"
      ? await billingCompanyOf({ session: CheckoutCompleted.parse(object).id })
      : await billingCompanyOf({ subscription: Subscription.parse(object).id });
  if (!orgId) return { outcome: "unknown_session", orgId: null };

  // 2. Then everything as that company, under row-level security, as the
  //    billing-webhook service: no person is behind this request.
  let newPlan: PlanId | null = null;
  const outcome = await forBilling(
    { orgId, actor: serviceActor("billing-webhook") },
    async (db): Promise<WebhookOutcome> => {
      // The lock makes two events for one company wait for each other, so
      // the order check below sees the other's result.
      const account = await accountOf(db, orgId, { lock: true });
      const { outcome, change } = await decide(db, handled, account);
      // Once per event: a second copy finds its ID taken and changes nothing.
      const recorded = await db.query(
        `INSERT INTO billing_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, $3, to_timestamp($4), $5)
         ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
        [handled.id, orgId, handled.type, handled.created, outcome],
      );
      if (recorded.rowCount === 0) return "duplicate";
      if (!change) return outcome;
      // The WHERE repeats the order check inside the write itself.
      await db.query(
        `INSERT INTO billing_accounts AS a (org_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end, last_event_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), now())
         ON CONFLICT (org_id) DO UPDATE SET plan = EXCLUDED.plan, status = EXCLUDED.status,
           stripe_customer_id = EXCLUDED.stripe_customer_id, stripe_subscription_id = EXCLUDED.stripe_subscription_id,
           current_period_end = EXCLUDED.current_period_end, last_event_at = EXCLUDED.last_event_at, updated_at = now()
         WHERE a.last_event_at IS NULL OR a.last_event_at <= EXCLUDED.last_event_at`,
        [orgId, change.plan, change.status, change.customer, change.subscription, change.periodEnd, handled.created],
      );
      if (handled.type === "checkout.session.completed" && change.subscription) {
        await db.query(
          "UPDATE billing_checkout_sessions SET stripe_subscription_id = $2, completed_at = now() WHERE session_id = $1 AND org_id = $3",
          [CheckoutCompleted.parse(object).id, change.subscription, orgId],
        );
      }
      newPlan = change.plan;
      return "applied";
    },
    { write: true },
  );
  // 3. Once it is committed, the company's usage object gets the new plan
  //    at once, so an upgrade works on the very next call. If this fails,
  //    the object reads Neon again within 10 minutes anyway.
  if (newPlan) {
    try {
      await companyUsageOf({ orgId }).setPlan(newPlan, handled.created * 1000);
    } catch (error) {
      logFailure("billing plan push", error);
    }
  }
  return { outcome, orgId };
}

// A webhook body is a few kilobytes; anything far bigger isn't Stripe's.
const MAX_BODY = 256 * 1024;

// POST /stripe/webhook. Answers:
// - 400 when the signature is missing, wrong or too old, or the body isn't an
//   event: nothing is read, nothing changes;
// - 200 once the event is handled (or recognised as one to ignore);
// - 500 when the database couldn't be reached: nothing was saved, and Stripe
//   tries again later, which is safe because each event applies once.
export async function stripeWebhook(request: Request): Promise<Response> {
  const actor = serviceActor("billing-webhook");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY) return Response.json({ error: "too_large" }, { status: 413 });
  const payload = await request.text();
  if (payload.length > MAX_BODY) return Response.json({ error: "too_large" }, { status: 413 });

  if (!(await isFromStripe(payload, request.headers.get("stripe-signature")))) {
    console.log(JSON.stringify({ event: "billing.webhook", actor, outcome: "bad_signature" }));
    return Response.json({ error: "invalid_signature" }, { status: 400 });
  }
  let event: StripeEvent;
  try {
    event = StripeEvent.parse(JSON.parse(payload));
  } catch {
    console.log(JSON.stringify({ event: "billing.webhook", actor, outcome: "bad_event" }));
    return Response.json({ error: "invalid_event" }, { status: 400 });
  }
  try {
    const { outcome, orgId } = await applyStripeEvent(event);
    // One line per event: which company, which type, what happened. No
    // amounts, customer or card details: Stripe keeps those.
    console.log(JSON.stringify({ event: "billing.webhook", actor, org: orgId, type: event.type, outcome }));
    return Response.json({ received: true, outcome });
  } catch (error) {
    // A malformed object inside a signed event, or the database: logged by
    // kind only, and Stripe will send it again.
    logFailure("stripe webhook", error);
    return Response.json({ error: "try_again" }, { status: 500 });
  }
}

export { StripeError };

// ------------------------------------------------ work counted by its size

// What is left of one kind of usage this month, for the caller's company.
export interface Allowance {
  readonly plan: PlanId;
  readonly limit: number;
  readonly used: number;
  readonly left: number;
}

export async function allowanceOf(ctx: Pick<TenantContext, "orgId">, kind: UsageKind): Promise<Allowance> {
  const usage = companyUsageOf(ctx);
  let snapshot = await usage.snapshot();
  if (!snapshot.plan) {
    await refreshPlan(ctx);
    snapshot = await usage.snapshot();
  }
  const plan = snapshot.plan ?? defaultPlan();
  const limit = PLANS[plan].limits[kind];
  const used = snapshot.used[kind];
  return { plan, limit, used, left: Math.max(0, limit - used) };
}

// Counts `units` for work that is about to start. On success, `refund` gives
// them back if the work then doesn't start after all (a report that was
// already running, a file already imported).
export async function chargeWork(
  ctx: Pick<TenantContext, "orgId">,
  kind: UsageKind,
  units: number,
): Promise<{ ok: true; month: string; refund: () => Promise<void> } | { ok: false; spend: Extract<Spend, { status: "limit" }> }> {
  const month = usageMonth();
  const spend = await spendUsage(ctx, kind, units);
  if (spend.status === "limit") return { ok: false, spend };
  if (spend.status !== "ok") throw new Error("plan still unknown after a refresh");
  return {
    ok: true,
    month,
    refund: async () => {
      try {
        await companyUsageOf(ctx).refund(kind, units, month);
      } catch (error) {
        logFailure("usage refund", error);
      }
    },
  };
}

// Gives back the units of work that started but then produced nothing (a
// report run that stopped before its report was built), at most once per
// work ID, in the month they were counted in. Throws if the usage object
// can't be reached, so a Workflow step tries again.
export async function refundWorkOnce(
  ctx: Pick<TenantContext, "orgId">,
  workId: string,
  kind: UsageKind,
  charge: { units: number; month: string },
): Promise<boolean> {
  return companyUsageOf(ctx).refundOnce(workId, kind, charge.units, charge.month);
}
