import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { companyEventsOf } from "./company-events";
import { forTenant } from "./db";
import { announceEvents, cursorOf, eventsAfter, parseCursor, streamPosition, type EventFilter } from "./event-outbox";
import { EVENT_TYPES, isEventName, type EventName } from "./events";
import { envelopeOf, type TenantContext } from "./tenant";
import { logFailure } from "./tool-result";
import { checkReadLimit, userStateOf } from "./user-state";
import { checkCallbackUrl, checkHostAddresses, decodeSecret, verifyEndpoint, type AddressCheck } from "./webhooks";

// The Events extension's delivery methods (step 15), for the caller's company
// only:
//   events/poll         the client asks for new events with a cursor
//   events/subscribe    the client gives an https URL, and the server POSTs
//                       signed events to it (src/event-consumer.ts)
//   events/unsubscribe  ends a webhook subscription
//
// Every method takes the company and the user from the request's tenant
// context (the verified token, membership checked this request), never from
// its params: no param names a company or a user. The subscription itself is
// keyed by the caller (company and user), the URL, the event and its
// arguments, so nobody can see, refresh or end another person's subscription.

// The error codes the Events specification defines (SEP-3415). ChatGPT's own
// documentation, written for an earlier draft, gives -32015 for a callback
// error; we follow the specification (NOTES.md).
export const EVENT_ERRORS = {
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

const invalid = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

// How often a polling client should come back when nothing is waiting.
export const NEXT_POLL_MS = 30_000;
const DEFAULT_POLL_EVENTS = 50;
const MAX_POLL_EVENTS = 100;

// Webhook subscriptions last a day at most, the specification's advice: the
// client refreshes before refreshBefore, and a client that has gone away is
// forgotten within a day. Never "no expiry": we would then have to keep
// delivering to an endpoint nobody may be watching. A very short suggestion
// is raised to 5 minutes, so refreshes can't flood the server.
export const MAX_TTL_MS = 24 * 60 * 60_000;
export const MIN_TTL_MS = 5 * 60_000;

// --------------------------------------------------- shared param checks

// The event type, or NotFound (an unknown event name).
function eventTypeOf(name: string): EventName {
  if (!isEventName(name)) {
    throw new ProtocolError(EVENT_ERRORS.NotFound, `Unknown event "${name.slice(0, 100)}". Call events/list for the events this server has.`, {
      kind: "event",
    });
  }
  return name;
}

// The arguments, checked against the event's inputSchema, as a filter and in
// one canonical form (keys sorted), so {} and {"min_total": undefined} are
// the same subscription.
function argumentsOf(name: EventName, raw: Record<string, unknown> | undefined): { canonical: string; filter: EventFilter } {
  const parsed = EVENT_TYPES[name].arguments.safeParse(raw ?? {});
  if (!parsed.success) {
    throw invalid(`The arguments don't match ${name}'s inputSchema: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const values = parsed.data as Record<string, unknown>;
  const entries = Object.keys(values)
    .sort()
    .filter((k) => values[k] !== undefined)
    .map((k) => [k, values[k]]);
  const minTotal = values.min_total;
  return {
    canonical: JSON.stringify(Object.fromEntries(entries)),
    filter: { name, ...(typeof minTotal === "number" && { minTotal }) },
  };
}

// The subscription's ID: a hash of its key (company, user, URL, event,
// arguments). The same on every refresh and after a restart, and it gives
// nothing away: it is only a label for the receiver, never accepted as input.
async function subscriptionIdOf(ctx: TenantContext, url: string, name: string, canonical: string): Promise<string> {
  const key = new TextEncoder().encode(JSON.stringify([ctx.orgId, ctx.userId, url, name, canonical]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${[...hash.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// One call to a write method counts against the user's rate limit (step 11),
// like a write tool.
async function takeWriteSlot(ctx: TenantContext, method: string): Promise<void> {
  let slot;
  try {
    slot = await userStateOf(ctx).takeWriteSlot();
  } catch (error) {
    logFailure(`${method} rate limit`, error);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "Stockroom couldn't check your rate limit just now. Try again in a moment.");
  }
  if (!slot.allowed) {
    throw new ProtocolError(EVENT_ERRORS.ResourceExhausted, `Rate limit reached. Try again in ${slot.retryAfterSeconds} seconds.`, {
      limit: "requests_per_minute",
      retryAfterMs: slot.retryAfterSeconds * 1000,
    });
  }
}

// The company's events can't be read just now (Neon unreachable).
function unavailable(method: string, error: unknown): ProtocolError {
  logFailure(method, error);
  return new ProtocolError(ProtocolErrorCode.InternalError, "Stockroom couldn't read your company's events just now. Try again in a moment.");
}

// ---------------------------------------------------------------- params

// Not strict: a client may add _meta and the routing fields the transport
// defines. Every field we read is checked.
// Bounded (step 16): a few short keys and a small value, whatever the event.
const Arguments = z
  .record(z.string().max(40), z.unknown())
  .refine((args) => Object.keys(args).length <= 10 && JSON.stringify(args).length <= 1000, "arguments must have at most 10 fields and 1000 characters.")
  .optional();
const Cursor = z.string().max(40).nullable().optional();
const MaxAge = z.int().min(0).max(Number.MAX_SAFE_INTEGER).optional();

const PollParams = z.object({
  name: z.string().max(200),
  arguments: Arguments,
  cursor: Cursor,
  maxAgeMs: MaxAge,
  maxEvents: z.int().min(1).max(10_000).optional(),
});

const SubscribeParams = z.object({
  name: z.string().max(200),
  arguments: Arguments,
  delivery: z.object({ mode: z.string().max(40).optional(), url: z.string().max(4096), secret: z.string().max(200) }),
  cursor: Cursor,
  maxAgeMs: MaxAge,
  ttlMs: z.int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});

const UnsubscribeParams = z.object({
  name: z.string().max(200),
  arguments: Arguments,
  delivery: z.object({ url: z.string().max(4096) }),
});

// ---------------------------------------------------------------- methods

export function registerEventDelivery(server: McpServer, ctx: TenantContext): void {
  // events/poll: the company's events of one type after the client's cursor.
  // The server keeps nothing per client: each poll carries everything.
  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params) => {
    // Clients poll on a timer, so polls have their own per-user limit (step
    // 16): a client stuck in a fast loop can't load the database for everyone.
    const refused = await checkReadLimit(ctx, "poll", "events/poll");
    if (refused) throw new ProtocolError(EVENT_ERRORS.ResourceExhausted, refused, { limit: "requests_per_minute" });
    const name = eventTypeOf(params.name);
    const { filter } = argumentsOf(name, params.arguments);
    const limit = Math.min(params.maxEvents ?? DEFAULT_POLL_EVENTS, MAX_POLL_EVENTS);
    const from = params.cursor == null ? null : parseCursor(params.cursor);
    if (params.cursor != null && from === null) throw invalid("Unknown cursor. Poll with cursor null to start from now.");
    let result;
    try {
      result = await forTenant(ctx, async (db) => {
        const { head, floor } = await streamPosition(db, ctx.orgId, params.maxAgeMs);
        // No cursor: start from now. No events, just where "now" is.
        if (from === null) return { events: [], cursor: cursorOf(head), truncated: false, hasMore: false };
        // A cursor ahead of the stream was never ours to give.
        if (from > head) return null;
        // Older than the replay floor (maxAgeMs, at most 30 days): start at
        // the floor, and say events may have been skipped.
        const start = Math.max(from, floor);
        const page = await eventsAfter(db, ctx.orgId, start, limit + 1, filter);
        const hasMore = page.length > limit;
        const events = page.slice(0, limit);
        return {
          events: events.map((e) => e.occurrence),
          // With more to come, the cursor is the last event sent; otherwise
          // the head, so a quiet stream still moves the client forward.
          cursor: cursorOf(hasMore ? events[events.length - 1]!.seq : head),
          truncated: from < floor,
          hasMore,
        };
      });
    } catch (error) {
      throw unavailable("events/poll", error);
    }
    if (!result) throw invalid("Unknown cursor. Poll with cursor null to start from now.");
    return { ...result, nextPollMs: NEXT_POLL_MS };
  });

  // events/subscribe: creates or refreshes a webhook subscription.
  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params) => {
    const name = eventTypeOf(params.name);
    const { canonical } = argumentsOf(name, params.arguments);
    const { delivery } = params;
    if (delivery.mode !== undefined && delivery.mode !== "webhook") {
      throw new ProtocolError(EVENT_ERRORS.Unsupported, `events/subscribe is for webhook delivery only. For "${delivery.mode.slice(0, 40)}", use events/poll.`, {
        feature: "deliveryMode",
        value: delivery.mode.slice(0, 40),
      });
    }
    const shape = checkCallbackUrl(delivery.url);
    if (!shape.ok) throw invalid(shape.reason);
    const url = shape.url.toString();
    if (!decodeSecret(delivery.secret)) {
      throw invalid("delivery.secret must be a Standard Webhooks secret: whsec_ followed by the base64 of 24 to 64 random bytes.");
    }
    const from = params.cursor == null ? null : parseCursor(params.cursor);
    if (params.cursor != null && from === null) throw invalid("Unknown cursor. Subscribe with cursor null to start from now.");
    await takeWriteSlot(ctx, "events/subscribe");

    const id = await subscriptionIdOf(ctx, url, name, canonical);
    const store = companyEventsOf(ctx);

    // First delivery to this URL for this user: the endpoint must show it
    // wants our deliveries (the challenge), after the URL's addresses pass.
    if (!(await store.isVerified(ctx.userId, url))) {
      const checks = new Map<string, Promise<AddressCheck>>();
      const address = checkHostAddresses(shape.url.hostname);
      checks.set(shape.url.hostname, address);
      const checked = await address;
      if (!checked.ok && !checked.retry) throw invalid(checked.reason);
      const verified = checked.ok
        ? await verifyEndpoint({ url, subscriptionId: id, secrets: [delivery.secret], addressChecks: checks })
        : ({ ok: false, error: "connection_refused" } as const);
      if (!verified.ok) {
        throw new ProtocolError(
          EVENT_ERRORS.CallbackEndpointError,
          `The callback endpoint failed verification (${verified.error}). It must answer the signed verification POST with 2xx and {"challenge": <the challenge>}.`,
          { reason: verified.error },
        );
      }
      await store.markVerified(ctx.userId, url);
    }

    // Where delivery starts. With no cursor: now. With one: from there, but
    // never before the replay floor (maxAgeMs, at most 30 days).
    let position;
    try {
      position = await forTenant(ctx, (db) => streamPosition(db, ctx.orgId, params.maxAgeMs));
    } catch (error) {
      throw unavailable("events/subscribe", error);
    }
    if (from !== null && from > position.head) throw invalid("Unknown cursor. Subscribe with cursor null to start from now.");
    const startAfter = from === null ? position.head : Math.max(from, position.floor);

    const ttl = Math.min(Math.max(params.ttlMs ?? MAX_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
    const expiresAt = Date.now() + ttl;
    const saved = await store.subscribe({
      id,
      orgId: ctx.orgId,
      userId: ctx.userId,
      name,
      arguments: canonical,
      url,
      secret: delivery.secret,
      expiresAt,
      startAfter,
    });
    if (!saved.ok) {
      throw new ProtocolError(EVENT_ERRORS.ResourceExhausted, `You have reached the limit of ${saved.max} webhook subscriptions. Unsubscribe from one first.`, {
        limit: saved.limit,
        max: saved.max,
      });
    }
    // Events waiting behind this subscription (a replay, or ones still on
    // their way): wake the consumer. This also catches up on any queue
    // message that was lost after a commit.
    if (saved.watermark < position.head) await announceEvents(envelopeOf(ctx));

    return {
      id,
      refreshBefore: new Date(expiresAt).toISOString(),
      cursor: cursorOf(saved.watermark),
      // Only a new subscription replays; a live one ignores the cursor.
      truncated: saved.created && from !== null && from < position.floor,
      ...(saved.status && { deliveryStatus: saved.status }),
    };
  });

  // events/unsubscribe: ends the caller's subscription with this key at once.
  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params) => {
    const name = eventTypeOf(params.name);
    const { canonical } = argumentsOf(name, params.arguments);
    const shape = checkCallbackUrl(params.delivery.url);
    // A URL we would never have accepted can't name a subscription.
    const url = shape.ok ? shape.url.toString() : params.delivery.url;
    await takeWriteSlot(ctx, "events/unsubscribe");
    const id = await subscriptionIdOf(ctx, url, name, canonical);
    if (!(await companyEventsOf(ctx).unsubscribe(id, ctx.userId))) {
      throw new ProtocolError(EVENT_ERRORS.NotFound, "You have no subscription with this event, arguments and URL.", { kind: "subscription" });
    }
    return {};
  });
}
