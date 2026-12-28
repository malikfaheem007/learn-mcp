import { env } from "cloudflare:workers";
import type { Db } from "./db";
import { OrderCreatedData, ThresholdReachedData, type EventName, type EventOccurrence } from "./events";
import { companyEventsOf } from "./company-events";
import type { TenantEnvelope } from "./tenant";
import { inSpan } from "./observability";
import { logFailure } from "./tool-result";

// The event outbox (db/migrations/0015_event_outbox.sql): writing events, in
// the same transaction as the orders that cause them, and reading them back
// for events/poll and for webhook delivery.
//
// Every function that takes a Db runs inside forTenant, so the company is set
// for the transaction and row-level security checks it; every query still
// names the company itself.

// Events older than this are no longer delivered or replayed. A client whose
// cursor is older is told so (truncated: true) and starts from 30 days ago.
export const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 86_400_000;

// Who caused the events: the rest of the tenant envelope, kept with each row.
export type EventCause = Pick<TenantEnvelope, "userId" | "requestId">;

// Money as Postgres prints numeric(14,2) ("12500.00", "-5.00"), in whole
// cents, so totals are compared exactly, never as floating point.
const cents = (amount: string): bigint => BigInt(amount.replace(".", ""));

type OrderRow = { order_no: string; order_date: string; customer_id: string; customer: string; units: number; order_total: string; month_start: string };

// Writes order.created for each order, and sales.threshold_reached for each
// month those orders took past the company's monthly target.
//
// The caller must hold the company's order-number lock (lockOrderNumbers in
// src/create-order.ts), as createOrder and the bulk import already do: seq is
// "the company's highest + 1", which is only safe while nobody else in the
// company can write an event. If a caller ever forgot, two events would get
// the same seq and the primary key would roll the whole order back, rather
// than letting a client skip an event.
//
// Any error here rolls back the orders too (one transaction), so an order
// never exists without its event.
export async function recordOrderEvents(
  db: Db,
  orgId: string,
  cause: EventCause,
  orderIds: string[],
): Promise<{ orderEvents: number; thresholdEvents: number }> {
  if (orderIds.length === 0) return { orderEvents: 0, thresholdEvents: 0 };

  // The orders as the payload names them, in the order they were created.
  const { rows: orders } = await db.query<OrderRow>(
    `SELECT o.order_no, o.order_date::text AS order_date, o.customer_id::text AS customer_id, c.name AS customer,
            sum(i.quantity)::int AS units,
            sum(i.quantity * i.unit_price)::numeric(14,2)::text AS order_total,
            date_trunc('month', o.order_date)::date::text AS month_start
       FROM orders o
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = $1 AND o.order_id = ANY ($2::bigint[])
      GROUP BY o.order_id, o.order_no, o.order_date, o.customer_id, c.name
      ORDER BY o.order_id`,
    [orgId, orderIds],
  );
  if (orders.length !== orderIds.length) {
    throw new Error(`recordOrderEvents found ${orders.length} of ${orderIds.length} orders`);
  }

  // The currency and the monthly target, each from its own table: a company
  // may have set one and not the other.
  const { rows: company } = await db.query<{ currency: string | null; target: string | null }>(
    `SELECT (SELECT currency FROM company_settings WHERE org_id = $1) AS currency,
            (SELECT monthly_target::text FROM company_playbook WHERE org_id = $1) AS target`,
    [orgId],
  );
  const currency = company[0]?.currency ?? null;
  const target = company[0]?.target ?? null;

  // order.created, one per order. Each payload is checked against its schema
  // before it is written. A customer's name is cut to the payload's limit
  // rather than failing the order.
  const created = orders.map((o) =>
    OrderCreatedData.parse({
      order_no: o.order_no,
      order_date: o.order_date,
      customer_id: Number(o.customer_id),
      customer: o.customer.slice(0, 200),
      units: o.units,
      order_total: o.order_total,
      currency,
    }),
  );
  await appendEvents(db, orgId, cause, created.map((data) => ({ name: "order.created", data })));

  // sales.threshold_reached: only with a target, and only for the months
  // these orders are in.
  if (target === null) return { orderEvents: created.length, thresholdEvents: 0 };
  const months = [...new Set(orders.map((o) => o.month_start))];
  const { rows: totals } = await db.query<{ month_start: string; total: string; already: boolean }>(
    `SELECT m.month_start::text AS month_start,
            coalesce((SELECT sum(i.quantity * i.unit_price)
                        FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
                       WHERE o.org_id = $1 AND o.order_date >= m.month_start
                         AND o.order_date < m.month_start + interval '1 month'), 0)::numeric(14,2)::text AS total,
            EXISTS (SELECT 1 FROM event_outbox e
                     WHERE e.org_id = $1 AND e.name = 'sales.threshold_reached'
                       AND e.month = m.month_start AND e.threshold = $3::numeric) AS already
       FROM unnest($2::date[]) AS m(month_start)`,
    [orgId, months, target],
  );

  const goal = cents(target);
  const crossings: ThresholdReachedData[] = [];
  for (const { month_start, total, already } of totals) {
    if (already) continue;
    const mine = orders.filter((o) => o.month_start === month_start);
    const after = cents(total);
    const before = after - mine.reduce((sum, o) => sum + cents(o.order_total), 0n);
    // Below the target before these orders, at or above it after.
    if (!(before < goal && after >= goal)) continue;
    // The order that took the month over: add them up in the order they were
    // made until the target is reached.
    let running = before;
    const crossing = mine.find((o) => (running += cents(o.order_total)) >= goal)!;
    crossings.push(
      ThresholdReachedData.parse({
        month: month_start.slice(0, 7),
        total,
        threshold: target,
        currency,
        order_no: crossing.order_no,
      }),
    );
  }
  await appendEvents(
    db,
    orgId,
    cause,
    crossings.map((data) => ({ name: "sales.threshold_reached", data, month: `${data.month}-01`, threshold: data.threshold })),
  );
  return { orderEvents: created.length, thresholdEvents: crossings.length };
}

type NewEvent = { name: EventName; data: object; month?: string; threshold?: string };

// Appends events after the company's highest seq, in the order given.
async function appendEvents(db: Db, orgId: string, cause: EventCause, events: NewEvent[]): Promise<void> {
  if (events.length === 0) return;
  const inserted = await db.query(
    `INSERT INTO event_outbox (org_id, seq, name, data, user_id, request_id, month, threshold)
     SELECT $1, last.seq + e.n, e.name, e.data, $2, $3, e.month, e.threshold
       FROM (SELECT coalesce(max(seq), 0) AS seq FROM event_outbox WHERE org_id = $1) AS last,
            unnest($4::text[], $5::jsonb[], $6::date[], $7::numeric[]) WITH ORDINALITY AS e(name, data, month, threshold, n)`,
    [
      orgId,
      cause.userId,
      cause.requestId,
      events.map((e) => e.name),
      events.map((e) => JSON.stringify(e.data)),
      events.map((e) => e.month ?? null),
      events.map((e) => e.threshold ?? null),
    ],
  );
  if (inserted.rowCount !== events.length) throw new Error(`appendEvents wrote ${inserted.rowCount} of ${events.length} events`);
}

// ------------------------------------------------------------- reading

export type StoredEvent = { seq: number; occurrence: EventOccurrence };

type EventRow = { seq: string; event_id: string; name: EventName; occurred_at: Date; data: Record<string, unknown> };

const toStored = (row: EventRow): StoredEvent => ({
  seq: Number(row.seq),
  occurrence: { eventId: `evt_${row.event_id}`, name: row.name, timestamp: row.occurred_at.toISOString(), data: row.data },
});

// What a reader may filter on: the event type, and for order.created a
// smallest order total.
export type EventFilter = { name?: EventName; minTotal?: number };

// Where a company's stream is now: its highest seq (0 if it has none), and
// the highest seq older than the replay floor, which is now minus maxAgeMs,
// and never further back than RETENTION_DAYS. Events at or before the floor
// are not delivered any more.
export async function streamPosition(db: Db, orgId: string, maxAgeMs?: number): Promise<{ head: number; floor: number }> {
  const age = Math.min(maxAgeMs ?? RETENTION_MS, RETENTION_MS);
  const { rows } = await db.query<{ head: string; floor: string }>(
    `SELECT coalesce(max(seq), 0) AS head,
            coalesce(max(seq) FILTER (WHERE occurred_at <= now() - make_interval(secs => $2::double precision / 1000)), 0) AS floor
       FROM event_outbox WHERE org_id = $1`,
    [orgId, age],
  );
  return { head: Number(rows[0]!.head), floor: Number(rows[0]!.floor) };
}

// The company's events after a seq, oldest first, at most `limit`, optionally
// of one type and from a smallest order total.
export async function eventsAfter(db: Db, orgId: string, after: number, limit: number, filter: EventFilter = {}): Promise<StoredEvent[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT seq, event_id, name, occurred_at, data
       FROM event_outbox
      WHERE org_id = $1 AND seq > $2
        AND ($3::text IS NULL OR name = $3)
        AND ($4::numeric IS NULL OR (name = 'order.created' AND (data->>'order_total')::numeric >= $4))
      ORDER BY seq
      LIMIT $5`,
    [orgId, after, filter.name ?? null, filter.minTotal ?? null, limit],
  );
  return rows.map(toStored);
}

// The company's latest events after the replay floor, at most `limit`,
// optionally of one type, returned oldest first. For list_recent_events,
// which a client with no cursor yet calls to ask "what happened lately?".
export async function latestEvents(db: Db, orgId: string, floor: number, limit: number, name?: EventName): Promise<StoredEvent[]> {
  const { rows } = await db.query<EventRow>(
    `SELECT seq, event_id, name, occurred_at, data
       FROM event_outbox
      WHERE org_id = $1 AND seq > $2
        AND ($3::text IS NULL OR name = $3)
      ORDER BY seq DESC
      LIMIT $4`,
    [orgId, floor, name ?? null, limit],
  );
  return rows.map(toStored).reverse();
}

// Whether an event passes a subscription's filter. The same rule as the SQL
// above, for the webhook consumer, which reads every type at once.
export function passes(event: EventOccurrence, filter: EventFilter): boolean {
  if (filter.name && event.name !== filter.name) return false;
  if (filter.minTotal === undefined) return true;
  return event.name === "order.created" && Number(event.data.order_total) >= filter.minTotal;
}

// --------------------------------------------------------------- cursors

// A cursor is the seq of the last event the client has, as text. Opaque to
// the client; checked here, so a made-up one is refused, not trusted.
export const cursorOf = (seq: number): string => String(seq);

export function parseCursor(cursor: string): number | null {
  if (!/^(0|[1-9]\d{0,15})$/.test(cursor)) return null;
  return Number(cursor);
}

// --------------------------------------------------- telling the queue

// After a transaction that wrote events has COMMITTED: tells the delivery
// queue that the company has new events. Never throws, because the order is
// already saved and the tool must say so. If the queue can't be reached, the
// company's events object is asked to tell it in a minute (an alarm), and the
// next event or subscription refresh for the company tells it too. Nothing is
// lost meanwhile: the events are in the outbox, and events/poll reads them
// from there.
export async function announceEvents(envelope: TenantEnvelope): Promise<void> {
  try {
    await inSpan("queue.send", { queue: "events", org: envelope.orgId, messages: 1 }, () => env.EVENTS.send({ tenant: envelope }));
  } catch (error) {
    logFailure("events queue", error);
    try {
      await companyEventsOf(envelope).remindLater(envelope);
    } catch (again) {
      logFailure("events reminder", again);
    }
  }
}
