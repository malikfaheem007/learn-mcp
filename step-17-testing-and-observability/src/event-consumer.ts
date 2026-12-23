import { env } from "cloudflare:workers";
import { z } from "zod";
import { companyEventsOf, type Subscription } from "./company-events";
import { forTenant } from "./db";
import { cursorOf, eventsAfter, passes, type EventFilter, type StoredEvent } from "./event-outbox";
import { isEventName } from "./events";
import { currentRole, resumeAsService, serviceActor, TenantEnvelope } from "./tenant";
import { inSpan } from "./observability";
import { logFailure } from "./tool-result";
import { controlMessageId, postSigned, type AddressCheck } from "./webhooks";

// The events queue's CONSUMER (step 15): webhook delivery, away from the tool
// call that caused the events. A tool saves an order and its events in one
// transaction, then puts one small message on this queue: "company X has new
// events". This consumer reads the company's webhook subscriptions, reads
// the outbox from where each subscription has got to, and POSTs each new
// event to each subscriber. So a slow or broken webhook endpoint never slows
// down a tool call.
//
// The queue delivers each message AT LEAST once, and two consumers may work
// on one company at the same moment. Neither sends an event twice to one
// subscription: each POST is claimed first in the company's ledger
// (CompanyEvents.claim), and one that is already delivered is skipped.
//
// The message carries the tenant envelope of the call that caused the events.
// Delivery doesn't act for that person, though: it sends to the
// subscribers, so each SUBSCRIBER's membership is checked again in the
// database before anything is sent to them. One who has left the company
// loses their subscriptions, and each of their endpoints is told so.

export const EVENT_QUEUE = "learn-mcp-step-17-events";

export const EventMessage = z.strictObject({ tenant: TenantEnvelope });
export type EventMessage = z.infer<typeof EventMessage>;

// Per run of the consumer, so one run stays well inside the Workers Free
// plan's 50 outside requests (each POST is one, and so is each address
// lookup). What is left over goes in another message.
export const EVENTS_PER_RUN = 25;
export const POSTS_PER_RUN = 20;

export async function consumeEventQueue(batch: MessageBatch<unknown>): Promise<void> {
  // One run per company, however many messages in the batch name it.
  const byCompany = new Map<string, { tenant: TenantEnvelope; messages: Message<unknown>[] }>();
  for (const message of batch.messages) {
    const parsed = EventMessage.safeParse(message.body);
    if (!parsed.success) {
      // Not ours, and trying again can't change that.
      console.log(JSON.stringify({ event: "events.batch", outcome: "malformed" }));
      message.ack();
      continue;
    }
    const { tenant } = parsed.data;
    const entry = byCompany.get(tenant.orgId) ?? { tenant, messages: [] };
    entry.messages.push(message);
    byCompany.set(tenant.orgId, entry);
  }
  for (const { tenant, messages } of byCompany.values()) {
    try {
      await publishEvents(tenant);
      for (const message of messages) message.ack();
    } catch (error) {
      // Neon, D1 or the company's object couldn't be reached. Nothing was
      // lost: the events are still in the outbox, and the ledger knows what
      // was sent. Try again after retryDelay (cloudflare.config.ts).
      logFailure(`${EVENT_QUEUE} (try ${messages[0]!.attempts})`, error);
      for (const message of messages) message.retry();
    }
  }
}

export type PublishSummary = { delivered: number; failed: number; dropped: number; skipped: number; removedUsers: number };

// Delivers one company's new events to its webhook subscribers. Exported for
// the tests, which pass their own fetch to stand in for the endpoints.
export async function publishEvents(tenant: TenantEnvelope, fetcher: typeof fetch = fetch): Promise<PublishSummary> {
  const summary: PublishSummary = { delivered: 0, failed: 0, dropped: 0, skipped: 0, removedUsers: 0 };
  const store = companyEventsOf(tenant);
  let subscriptions = await store.forDelivery(tenant.orgId);
  // No subscribers: nothing to send, and no reason to wake the database.
  if (subscriptions.length === 0) return summary;

  // Is each subscriber still a member? Asked now, in D1, never taken from
  // the message or the subscription.
  const checks = new Map<string, Promise<AddressCheck>>();
  for (const userId of new Set(subscriptions.map((s) => s.userId))) {
    if (await currentRole(env.DB, tenant.orgId, userId)) continue;
    const removed = await store.removeUser(userId);
    summary.removedUsers++;
    log(tenant, { outcome: "subscriber removed", subscriptions: removed.length });
    for (const s of removed) await tellTerminated(s, fetcher, checks);
  }
  subscriptions = await store.forDelivery(tenant.orgId);
  if (subscriptions.length === 0) return summary;

  // The events after each subscription's watermark, all read in one
  // transaction as the company (row-level security on), and only from this
  // company's outbox.
  const company = await resumeAsService("event-delivery", tenant);
  if (!company) throw new Error("The event message's envelope is not valid");
  const watermarks = [...new Set(subscriptions.map((s) => s.watermark))];
  const pages = await forTenant(company, async (db) => {
    const found = new Map<number, StoredEvent[]>();
    for (const w of watermarks) found.set(w, await eventsAfter(db, tenant.orgId, w, EVENTS_PER_RUN));
    return found;
  });

  let posts = 0;
  let outOfPosts = false;
  let moreNow = false;
  let retryAt: number | null = null;
  const later = (at: number) => (retryAt = retryAt === null ? at : Math.min(retryAt, at));

  // Users found gone during this run, so each is removed and told once.
  const gone = new Set<string>();
  for (const subscription of subscriptions) {
    if (gone.has(subscription.userId)) continue;
    const page = pages.get(subscription.watermark) ?? [];
    const filter = filterOf(subscription);
    // The watermark moves only over events that are all settled, one after
    // another: a delivery still being retried holds it back, so a cursor a
    // client saves never skips an event it hasn't had.
    let through = subscription.watermark;
    let unbroken = true;
    for (const event of page) {
      let settled: boolean;
      if (!passes(event.occurrence, filter)) {
        settled = true;
      } else if (posts >= POSTS_PER_RUN) {
        settled = false;
        outOfPosts = true;
      } else if (!(await currentRole(env.DB, tenant.orgId, subscription.userId))) {
        // Step 16, authority at run time: each POST sends the company's data
        // out for this subscriber, so their membership is read again right
        // before it, not only once at the start of the run (a run can make
        // up to POSTS_PER_RUN posts). Removed since: stop, end their
        // subscriptions and tell their endpoints, as at the start.
        gone.add(subscription.userId);
        const removed = await store.removeUser(subscription.userId);
        summary.removedUsers++;
        log(tenant, { outcome: "subscriber removed", subscriptions: removed.length });
        for (const s of removed) await tellTerminated(s, fetcher, checks);
        break;
      } else {
        const claim = await store.claim(subscription.id, event.occurrence.eventId, event.seq);
        if (claim.go === "done") {
          settled = true;
          summary.skipped++;
        } else if (claim.go === "wait") {
          settled = false;
          later(claim.until);
        } else {
          posts++;
          // The body is the event, with the watermark as its cursor: safe for
          // the client to save, because everything up to it is settled.
          const body = JSON.stringify({ ...event.occurrence, cursor: cursorOf(through) });
          const result = await postSigned({
            url: subscription.url,
            subscriptionId: subscription.id,
            // ChatGPT expects webhook-id to be the event's ID (NOTES.md).
            messageId: event.occurrence.eventId,
            secrets: subscription.secrets,
            body,
            fetcher,
            addressChecks: checks,
          });
          const outcome = await store.settle(
            subscription.id,
            event.occurrence.eventId,
            result.ok ? { ok: true } : { ok: false, error: result.error, retry: result.retry },
          );
          log(tenant, {
            outcome: outcome.status,
            subscription: subscription.id,
            event_id: event.occurrence.eventId,
            attempt: claim.attempt,
            ...(!result.ok && { error: result.error }),
          });
          if (outcome.status === "failed") {
            settled = false;
            summary.failed++;
            later(outcome.retryAt);
          } else {
            settled = true;
            if (outcome.status === "delivered") summary.delivered++;
            else summary.dropped++;
          }
        }
      }
      if (!settled) unbroken = false;
      else if (unbroken) through = event.seq;
    }
    if (gone.has(subscription.userId)) continue;
    if (through > subscription.watermark) await store.advance(subscription.id, through);
    // A full page, all settled: there may be more right behind it.
    if (page.length === EVENTS_PER_RUN && unbroken) moreNow = true;
  }
  // Out of POSTs for this run: carry on in the next.
  if (outOfPosts) moreNow = true;

  // What's left: at once, or when the next retry is due. A new message (not
  // message.retry), so a slow endpoint doesn't use up the message's own
  // tries, which are kept for errors like an unreachable database.
  if (moreNow) {
    await inSpan("queue.send", { queue: "events", org: tenant.orgId, messages: 1 }, () => env.EVENTS.send({ tenant }));
  } else if (retryAt !== null) {
    const seconds = Math.min(Math.max(Math.ceil((retryAt - Date.now()) / 1000), 1), 900);
    await inSpan("queue.send", { queue: "events", org: tenant.orgId, messages: 1, delay_seconds: seconds }, () =>
      env.EVENTS.send({ tenant }, { delaySeconds: seconds }),
    );
  }
  return summary;
}

// A subscription's filter, from the arguments it was made with.
function filterOf(subscription: Subscription): EventFilter {
  const args = JSON.parse(subscription.arguments) as { min_total?: number };
  return {
    ...(isEventName(subscription.name) && { name: subscription.name }),
    ...(typeof args.min_total === "number" && { minTotal: args.min_total }),
  };
}

// Tells an endpoint that its subscription has ended because the subscriber
// lost access: a signed "terminated" envelope, sent once, without retries.
async function tellTerminated(subscription: Subscription, fetcher: typeof fetch, checks: Map<string, Promise<AddressCheck>>): Promise<void> {
  try {
    await postSigned({
      url: subscription.url,
      subscriptionId: subscription.id,
      messageId: controlMessageId("terminated"),
      secrets: subscription.secrets,
      body: JSON.stringify({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } }),
      fetcher,
      addressChecks: checks,
    });
  } catch (error) {
    logFailure("events terminated", error);
  }
}

// One line per delivery or change: which company, the request that caused
// the events, the subscription and event IDs, and what happened. Never a
// URL, a secret or a payload.
// actor: who is acting. Delivery runs with no person behind it, as the
// server's own service identity (src/tenant.ts, SERVICES); `request` is
// only the request that caused the events, not someone acting now.
function log(tenant: TenantEnvelope, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event: "events.delivery", actor: serviceActor("event-delivery"), org: tenant.orgId, request: tenant.requestId, ...fields }));
}
