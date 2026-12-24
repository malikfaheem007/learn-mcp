import { DurableObject, exports } from "cloudflare:workers";
import { inSpan } from "./observability";
import { serviceActor, tenantObjectName, type TenantContext, type TenantEnvelope } from "./tenant";

// One CompanyEvents Durable Object per company, named "org:<orgId>" from the
// verified company (tenantObjectName(ctx, "company")). It holds the company's
// webhook subscriptions (events/subscribe) and how far each has got:
//
//   subscriptions  who subscribed, to what, where to POST, the client's
//                  signing secret, until when, and the subscription's
//                  watermark: the seq up to which every event has been
//                  delivered or given up on (the cursor it is safe to resume from)
//   verified_urls  which (user, URL) pairs passed the verification challenge,
//                  so a refresh doesn't challenge the endpoint again
//   deliveries     the ledger: one row per (subscription, event) being sent or
//                  sent, so an event is POSTed once per subscription even when
//                  the queue hands the same work to two consumers at once
//
// Why one object per company, and not the per-user UserState from step 11:
// sales.threshold_reached is a company-wide event, and every order.created
// goes to every subscribed member. With subscriptions in each user's own
// object, the consumer would first have to find every member's object and ask
// each one; here it asks one object. The cost: this object holds every
// member's subscriptions, so it checks the user on every change, and a busy
// company's deliveries all pass through one object (NOTES.md has the
// trade-off).
//
// The object holds state only. It never talks to Neon and never POSTs: the
// consumer (src/event-consumer.ts) does both, and checks each subscriber is
// still a member before it delivers to them.

// Limits, so one user or one company can't make the server hold (and POST
// to) without end.
export const MAX_SUBSCRIPTIONS_PER_USER = 10;
export const MAX_SUBSCRIPTIONS_PER_COMPANY = 100;

// A verified URL stays verified for a day; then the next subscribe or refresh
// challenges it again.
export const VERIFIED_FOR_MS = 24 * 60 * 60_000;

// Each event is tried at most this many times per subscription, waiting
// longer each time (30 s, 1, 2, 4 minutes): about 7.5 minutes in all, within
// the specification's advice of 3 to 5 tries over 10 to 15 minutes. Then it
// is given up on (abandoned), and the subscription's watermark moves past it.
export const MAX_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000];

// While one consumer is POSTing an event, no other may. If that consumer dies
// mid-POST, another may try after this long.
const SENDING_LEASE_MS = 60_000;

// After this many failed deliveries in a row, delivery is suspended
// (active: false) until the client refreshes the subscription.
export const SUSPEND_AFTER_FAILURES = 20;

// When the queue couldn't be told about new events, the alarm tells it after
// this long.
const REMIND_AFTER_MS = 60_000;

export interface Subscription {
  id: string;
  userId: string;
  name: string;
  // The subscription's arguments, as canonical JSON.
  arguments: string;
  url: string;
  // The client's current secret, and the one before it while a rotation is in
  // its grace hour.
  secrets: string[];
  watermark: number;
  expiresAt: number;
}

export interface DeliveryStatus {
  active: boolean;
  lastDeliveryAt: string | null;
  lastError: string | null;
  failedSince?: string;
}

export type SubscribeInput = {
  id: string;
  orgId: string;
  userId: string;
  name: string;
  arguments: string;
  url: string;
  secret: string;
  expiresAt: number;
  // Where delivery starts for a new (or lapsed) subscription: a seq.
  startAfter: number;
};

export type SubscribeResult =
  | { ok: true; created: boolean; watermark: number; status: DeliveryStatus | null }
  | { ok: false; limit: "subscriptions_per_user" | "subscriptions_per_company"; max: number };

// What claim says: send it now, it's done already (or another consumer has
// it), or wait until a retry is due.
export type Claim = { go: "send"; attempt: number } | { go: "done" } | { go: "wait"; until: number };

// What became of one try.
export type Settled = { status: "delivered" | "dropped" | "abandoned" } | { status: "failed"; retryAt: number };

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

type SubscriptionRow = {
  id: string;
  user_id: string;
  name: string;
  arguments: string;
  url: string;
  secret: string;
  old_secret: string | null;
  old_secret_until: number | null;
  watermark: number;
  expires_at: number;
};

export class CompanyEvents extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.createTables());
  }

  private createTables(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS subscriptions (
        id               TEXT PRIMARY KEY,
        org_id           TEXT NOT NULL,
        user_id          TEXT NOT NULL,
        name             TEXT NOT NULL,
        arguments        TEXT NOT NULL,
        url              TEXT NOT NULL,
        secret           TEXT NOT NULL,
        old_secret       TEXT,
        old_secret_until INTEGER,
        watermark        INTEGER NOT NULL,
        expires_at       INTEGER NOT NULL,
        created_at       INTEGER NOT NULL,
        active           INTEGER NOT NULL DEFAULT 1,
        failures         INTEGER NOT NULL DEFAULT 0,
        last_delivery_at INTEGER,
        last_error       TEXT,
        failed_since     INTEGER
      )`);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS verified_urls (
        user_id TEXT NOT NULL,
        url     TEXT NOT NULL,
        until   INTEGER NOT NULL,
        PRIMARY KEY (user_id, url)
      )`);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription_id TEXT NOT NULL,
        event_id        TEXT NOT NULL,
        seq             INTEGER NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('sending', 'failed', 'delivered', 'dropped', 'abandoned')),
        attempts        INTEGER NOT NULL DEFAULT 0,
        next_at         INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      )`);
    // The queue reminder (remindLater): at most one, the envelope to send.
    sql.exec(`CREATE TABLE IF NOT EXISTS reminder (id INTEGER PRIMARY KEY CHECK (id = 1), envelope TEXT NOT NULL)`);
  }

  // Like UserState, each method's SQL runs with no await in between, so it is
  // one atomic step: two consumers claiming the same delivery at the same
  // moment are let in one at a time, and only the first gets "send".

  // ------------------------------------------------------- subscriptions

  isVerified(userId: string, url: string): boolean {
    const row = this.ctx.storage.sql
      .exec<{ until: number }>("SELECT until FROM verified_urls WHERE user_id = ? AND url = ?", userId, url)
      .toArray()[0];
    return row !== undefined && row.until > Date.now();
  }

  async markVerified(userId: string, url: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO verified_urls (user_id, url, until) VALUES (?, ?, ?) ON CONFLICT (user_id, url) DO UPDATE SET until = excluded.until",
      userId,
      url,
      Date.now() + VERIFIED_FOR_MS,
    );
    await this.scheduleAlarm();
  }

  // Creates a subscription, or refreshes one with the same ID (the same user,
  // URL, event and arguments): a new expiry, the newest secret, and delivery
  // switched back on. A live subscription keeps its watermark, whatever
  // cursor the refresh brings; a new or lapsed one starts after startAfter.
  async subscribe(input: SubscribeInput): Promise<SubscribeResult> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const existing = sql
      .exec<SubscriptionRow & { active: number; last_delivery_at: number | null; last_error: string | null; failed_since: number | null }>(
        "SELECT * FROM subscriptions WHERE id = ? AND org_id = ? AND user_id = ?",
        input.id,
        input.orgId,
        input.userId,
      )
      .toArray()[0];

    if (existing && existing.expires_at > now) {
      // A new secret: keep the old one for an hour and sign with both, so
      // deliveries already on their way still check out at the receiver.
      const rotating = existing.secret !== input.secret;
      sql.exec(
        `UPDATE subscriptions
            SET secret = ?, old_secret = ?, old_secret_until = ?, expires_at = ?, active = 1, failures = 0
          WHERE id = ?`,
        input.secret,
        rotating ? existing.secret : existing.old_secret,
        rotating ? now + 60 * 60_000 : existing.old_secret_until,
        input.expiresAt,
        input.id,
      );
      await this.scheduleAlarm();
      return {
        ok: true,
        created: false,
        watermark: existing.watermark,
        status: {
          active: existing.active === 1,
          lastDeliveryAt: iso(existing.last_delivery_at),
          lastError: existing.last_error,
          ...(existing.failed_since !== null && { failedSince: iso(existing.failed_since)! }),
        },
      };
    }

    // New, or lapsed: the limits count live subscriptions only.
    if (existing) this.deleteSubscription(input.id);
    const count = (where: string, ...values: string[]) =>
      sql.exec<{ n: number }>(`SELECT count(*) AS n FROM subscriptions WHERE expires_at > ? AND ${where}`, now, ...values).one().n;
    if (count("user_id = ?", input.userId) >= MAX_SUBSCRIPTIONS_PER_USER) {
      return { ok: false, limit: "subscriptions_per_user", max: MAX_SUBSCRIPTIONS_PER_USER };
    }
    if (count("1 = 1") >= MAX_SUBSCRIPTIONS_PER_COMPANY) {
      return { ok: false, limit: "subscriptions_per_company", max: MAX_SUBSCRIPTIONS_PER_COMPANY };
    }
    sql.exec(
      `INSERT INTO subscriptions (id, org_id, user_id, name, arguments, url, secret, watermark, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.orgId,
      input.userId,
      input.name,
      input.arguments,
      input.url,
      input.secret,
      input.startAfter,
      input.expiresAt,
      now,
    );
    await this.scheduleAlarm();
    return { ok: true, created: true, watermark: input.startAfter, status: null };
  }

  // Ends one of the user's subscriptions. False if they have no such one.
  unsubscribe(id: string, userId: string): boolean {
    const found = this.ctx.storage.sql.exec("SELECT 1 FROM subscriptions WHERE id = ? AND user_id = ?", id, userId).toArray().length > 0;
    if (found) this.deleteSubscription(id);
    return found;
  }

  // The live subscriptions the consumer delivers to: not expired, not
  // suspended, and of this company only (the object is the company's anyway;
  // the org_id check is the backstop).
  forDelivery(orgId: string): Subscription[] {
    const now = Date.now();
    return this.ctx.storage.sql
      .exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE org_id = ? AND expires_at > ? AND active = 1 ORDER BY created_at", orgId, now)
      .toArray()
      .map((s) => ({
        id: s.id,
        userId: s.user_id,
        name: s.name,
        arguments: s.arguments,
        url: s.url,
        secrets: s.old_secret && (s.old_secret_until ?? 0) > now ? [s.secret, s.old_secret] : [s.secret],
        watermark: s.watermark,
        expiresAt: s.expires_at,
      }));
  }

  // Removes every subscription of a user who has left the company, and hands
  // them back, so the consumer can tell each endpoint (a terminated envelope).
  removeUser(userId: string): Subscription[] {
    const gone = this.ctx.storage.sql
      .exec<SubscriptionRow>("SELECT * FROM subscriptions WHERE user_id = ?", userId)
      .toArray()
      .map((s) => ({
        id: s.id,
        userId: s.user_id,
        name: s.name,
        arguments: s.arguments,
        url: s.url,
        secrets: [s.secret],
        watermark: s.watermark,
        expiresAt: s.expires_at,
      }));
    for (const s of gone) this.deleteSubscription(s.id);
    this.ctx.storage.sql.exec("DELETE FROM verified_urls WHERE user_id = ?", userId);
    return gone;
  }

  private deleteSubscription(id: string): void {
    this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
    this.ctx.storage.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
  }

  // ------------------------------------------------------------ the ledger

  // Asks to send one event to one subscription. Only one caller at a time is
  // told "send"; one that finds it delivered (or given up on) is told "done",
  // which is how a duplicate queue message ends up sending nothing twice.
  claim(subscriptionId: string, eventId: string, seq: number): Claim {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // Behind the watermark: settled already, and its ledger row may have been
    // forgotten (advance). A consumer that read its page before another one
    // moved the watermark lands here, and sends nothing. A subscription that
    // has ended gets nothing either.
    const subscription = sql.exec<{ watermark: number }>("SELECT watermark FROM subscriptions WHERE id = ?", subscriptionId).toArray()[0];
    if (!subscription || seq <= subscription.watermark) return { go: "done" };
    const row = sql
      .exec<{ status: string; attempts: number; next_at: number }>(
        "SELECT status, attempts, next_at FROM deliveries WHERE subscription_id = ? AND event_id = ?",
        subscriptionId,
        eventId,
      )
      .toArray()[0];
    if (row && row.status !== "sending" && row.status !== "failed") return { go: "done" };
    if (row && row.next_at > now) return { go: "wait", until: row.next_at };
    const attempt = (row?.attempts ?? 0) + 1;
    sql.exec(
      `INSERT INTO deliveries (subscription_id, event_id, seq, status, attempts, next_at) VALUES (?, ?, ?, 'sending', ?, ?)
       ON CONFLICT (subscription_id, event_id) DO UPDATE SET status = 'sending', attempts = excluded.attempts, next_at = excluded.next_at`,
      subscriptionId,
      eventId,
      seq,
      attempt,
      now + SENDING_LEASE_MS,
    );
    return { go: "send", attempt };
  }

  // Records how a try went. A failure is tried again later, until
  // MAX_ATTEMPTS; then the event is given up on for this subscription.
  // `retry: false` (410 Gone, 413, a refused address) gives up at once.
  async settle(subscriptionId: string, eventId: string, outcome: { ok: true } | { ok: false; error: string; retry: boolean }): Promise<Settled> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const row = sql
      .exec<{ attempts: number }>("SELECT attempts FROM deliveries WHERE subscription_id = ? AND event_id = ?", subscriptionId, eventId)
      .toArray()[0];
    if (!row) return { status: "abandoned" };
    let settled: Settled;
    if (outcome.ok) settled = { status: "delivered" };
    else if (!outcome.retry) settled = { status: "dropped" };
    else if (row.attempts >= MAX_ATTEMPTS) settled = { status: "abandoned" };
    else settled = { status: "failed", retryAt: now + RETRY_DELAYS_MS[row.attempts - 1]! };
    sql.exec(
      "UPDATE deliveries SET status = ?, next_at = ? WHERE subscription_id = ? AND event_id = ?",
      settled.status,
      settled.status === "failed" ? settled.retryAt : now,
      subscriptionId,
      eventId,
    );
    // The subscription's health, for deliveryStatus on its next refresh.
    if (outcome.ok) {
      sql.exec("UPDATE subscriptions SET failures = 0, last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", now, subscriptionId);
    } else {
      sql.exec(
        `UPDATE subscriptions
            SET failures = failures + 1, last_error = ?, failed_since = coalesce(failed_since, ?),
                active = CASE WHEN failures + 1 >= ? THEN 0 ELSE active END
          WHERE id = ?`,
        outcome.error,
        now,
        SUSPEND_AFTER_FAILURES,
        subscriptionId,
      );
    }
    return settled;
  }

  // Moves a subscription's watermark forward (never back) once every event up
  // to seq is delivered or given up on, and forgets the ledger rows behind it.
  advance(subscriptionId: string, seq: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec("UPDATE subscriptions SET watermark = max(watermark, ?) WHERE id = ?", seq, subscriptionId);
    sql.exec(
      `DELETE FROM deliveries WHERE subscription_id = ? AND status IN ('delivered', 'dropped', 'abandoned')
         AND seq <= (SELECT watermark FROM subscriptions WHERE id = ?)`,
      subscriptionId,
      subscriptionId,
    );
  }

  // --------------------------------------------------- the queue reminder

  // Called when telling the queue about new events failed: the alarm tells
  // it after a minute instead.
  async remindLater(envelope: TenantEnvelope): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO reminder (id, envelope) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET envelope = excluded.envelope",
      JSON.stringify(envelope),
    );
    const at = Date.now() + REMIND_AFTER_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }

  // ------------------------------------------------------------- the alarm

  // Sends a pending queue reminder, removes expired subscriptions and
  // verifications, and sets the next alarm. Safe to run twice: each step
  // looks at what is stored now. If the reminder can't be sent, it throws,
  // and Cloudflare runs the alarm again later.
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const reminder = sql.exec<{ envelope: string }>("SELECT envelope FROM reminder WHERE id = 1").toArray()[0];
    if (reminder) {
      // Re-queued by the "event-reminder" service identity (src/tenant.ts):
      // nobody's rights are used here, and the consumer checks each
      // subscriber again before every post.
      const tenant = JSON.parse(reminder.envelope) as TenantEnvelope;
      await inSpan("queue.send", { queue: "events", org: tenant.orgId, messages: 1 }, () => this.env.EVENTS.send({ tenant }));
      sql.exec("DELETE FROM reminder WHERE id = 1");
      console.log(JSON.stringify({ event: "events.reminder", actor: serviceActor("event-reminder"), org: tenant.orgId }));
    }
    for (const { id } of sql.exec<{ id: string }>("SELECT id FROM subscriptions WHERE expires_at <= ?", now).toArray()) {
      this.deleteSubscription(id);
    }
    sql.exec("DELETE FROM verified_urls WHERE until <= ?", now);
    await this.scheduleAlarm();
  }

  // The next alarm: the earliest expiry or verification to remove, or a
  // pending reminder. (Retries of failed deliveries are not the alarm's job:
  // the consumer queues a delayed message for them.) With nothing left at
  // all, the object's storage is deleted, so a company with no subscriptions
  // costs nothing to keep.
  private async scheduleAlarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const pending = sql.exec("SELECT 1 FROM reminder").toArray().length > 0;
    const next = sql
      .exec<{ at: number | null }>(
        "SELECT min(at) AS at FROM (SELECT min(expires_at) AS at FROM subscriptions UNION ALL SELECT min(until) FROM verified_urls)",
      )
      .one().at;
    if (next === null && !pending) {
      await this.ctx.storage.deleteAlarm();
      // Nothing to expire means no subscriptions, so no deliveries either.
      await this.ctx.storage.deleteAll();
      this.createTables();
      return;
    }
    const at = next ?? Date.now() + REMIND_AFTER_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
}

// The company's events object. The name comes from the verified company,
// never from tool or method input, so a caller can only ever reach their own
// company's subscriptions. This is the only place that opens one.
export function companyEventsOf(ctx: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<CompanyEvents> {
  return exports.CompanyEvents.getByName(tenantObjectName(ctx, "company"));
}
