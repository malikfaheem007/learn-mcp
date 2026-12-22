import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditMessage } from "../src/audit";
import { companyEventsOf } from "../src/company-events";
import { EVENT_QUEUE, publishEvents } from "../src/event-consumer";
import { EVENT_ERRORS } from "../src/event-methods";
import worker from "../src/index";
import { envelopeOf } from "../src/tenant";
import { callTool, rpcAs, signedUp, type Identity, type RpcAnswer } from "./helpers";
import { withOwner } from "./owner-db";

// Delivering events (step 15): events/poll, events/subscribe and
// events/unsubscribe (src/event-methods.ts), and the queue consumer that
// POSTs webhook deliveries (src/event-consumer.ts).
//
// No real endpoint is called: fetch is replaced by a fake web that answers
// the DNS lookups (DNS over HTTPS) and plays the webhook receivers, and
// records every POST. The events queue's send is replaced too, so each test
// runs the consumer itself, when it wants, except the last one, which goes
// through the real local queue.
//
// Each test makes its own small company (one customer, one product) and its
// own users, so subscriptions from one test never receive another test's
// events.

// ------------------------------------------------------------ companies

type Company = { orgId: string; admin: Identity };

async function newCompany(): Promise<Company> {
  const orgId = `org-${crypto.randomUUID()}`;
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')", [orgId]);
    await db.query("INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 1, 1, 'Notebook A5', 150)", [orgId]);
    await db.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Gilgit Books', 'orders@gilgitbooks.example', 'Gilgit')",
      [orgId],
    );
    await db.query("COMMIT");
  });
  return { orgId, admin: await signedUp("admin", orgId) };
}

// An order of 2 notebooks: 300.00.
const order = async (who: Identity, quantity = 2) => {
  const result = await callTool(who, "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity }] });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return result.structuredContent as { order_no: string; order_total: string };
};

const rpc = (who: Identity, method: string, params: Record<string, unknown>) => rpcAs(who, method, params, { tasks: false, events: true });
const errorOf = (answer: RpcAnswer) => answer.error as { code: number; message: string; data?: Record<string, unknown> } | undefined;

// -------------------------------------------------------- the fake web

type Hit = { url: string; headers: Headers; body: string; redirect?: string };
let hits: Hit[] = [];
// host -> its one address, or "NXDOMAIN". Any other host is public.
const dns = new Map<string, string>();
// host -> how its receiver answers. Others echo a challenge and accept events.
const answers = new Map<string, (body: Record<string, unknown>) => Response>();
const echo = (body: Record<string, unknown>) =>
  body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok");
let sends: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  hits = [];
  dns.clear();
  answers.clear();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname === "cloudflare-dns.com") {
      const name = url.searchParams.get("name")!;
      const address = dns.get(name) ?? "93.184.216.34";
      if (address === "NXDOMAIN") return Response.json({ Status: 3 });
      const v6 = address.includes(":");
      const wanted = (url.searchParams.get("type") === "AAAA") === v6;
      return Response.json({ Status: 0, Answer: wanted ? [{ type: v6 ? 28 : 1, data: address }] : [] });
    }
    const body = typeof init?.body === "string" ? init.body : "";
    hits.push({ url: url.href, headers: new Headers(init?.headers), body, redirect: init?.redirect });
    return (answers.get(url.hostname) ?? echo)(JSON.parse(body || "{}") as Record<string, unknown>);
  });
  sends = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

// A receiver URL of our own, on a host nobody else uses.
const hookUrl = (label = "hooks") => `https://${label}-${crypto.randomUUID().slice(0, 8)}.receiver.dev/mcp/events`;
const hostOf = (url: string) => new URL(url).hostname;
const newSecret = (bytes = 32) => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))}`;
// What a receiver got: event deliveries (no "type") or control envelopes.
const eventsAt = (url: string) => hits.filter((h) => h.url === url && !("type" in JSON.parse(h.body)));
const controlsAt = (url: string) => hits.filter((h) => h.url === url && "type" in JSON.parse(h.body));

// Checks a delivery's Standard Webhooks signature with the secret, as a
// receiver would: HMAC-SHA256 over "id.timestamp.body", base64, "v1,".
async function signedWith(secret: string, hit: Hit): Promise<boolean> {
  const bytes = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signed = new TextEncoder().encode(`${hit.headers.get("webhook-id")}.${hit.headers.get("webhook-timestamp")}.${hit.body}`);
  for (const signature of hit.headers.get("webhook-signature")!.split(" ")) {
    const raw = Uint8Array.from(atob(signature.replace(/^v1,/, "")), (c) => c.charCodeAt(0));
    if (await crypto.subtle.verify("HMAC", key, raw, signed)) return true;
  }
  return false;
}

type Subscribed = { id: string; refreshBefore: string; cursor: string; truncated: boolean; deliveryStatus?: Record<string, unknown> };
async function subscribe(who: Identity, url: string, secret: string, extra: Record<string, unknown> = {}): Promise<Subscribed> {
  const answer = await rpc(who, "events/subscribe", { name: "order.created", arguments: {}, delivery: { mode: "webhook", url, secret }, ...extra });
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  return answer.result as Subscribed;
}

type Polled = { events: { eventId: string; name: string; timestamp: string; data: Record<string, unknown> }[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number };
const poll = async (who: Identity, params: Record<string, unknown>) => {
  const answer = await rpc(who, "events/poll", { name: "order.created", ...params });
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  return answer.result as Polled;
};

// =========================================================== events/poll

describe("events/poll", () => {
  it("starts from now with a null cursor, then returns each new order once", async () => {
    const { admin } = await newCompany();
    const start = await poll(admin, { cursor: null });
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 30_000 });

    const made = await order(admin);
    const next = await poll(admin, { cursor: start.cursor });
    expect(next.events).toHaveLength(1);
    expect(next.events[0]).toMatchObject({ name: "order.created", data: { order_no: made.order_no, order_total: "300.00", customer: "Gilgit Books", currency: null } });
    expect(next.events[0]!.eventId).toMatch(/^evt_[0-9a-f-]{36}$/);
    expect(Number(next.cursor)).toBeGreaterThan(Number(start.cursor));
    // Nothing new since: an empty, cheap answer.
    expect((await poll(admin, { cursor: next.cursor })).events).toEqual([]);
  });

  it("applies min_total, and pages with maxEvents", async () => {
    const { admin } = await newCompany();
    const { cursor } = await poll(admin, { cursor: null });
    await order(admin, 1); // 150.00
    await order(admin, 4); // 600.00
    const large = await poll(admin, { cursor, arguments: { min_total: 500 } });
    expect(large.events.map((e) => e.data.order_total)).toEqual(["600.00"]);

    const first = await poll(admin, { cursor, maxEvents: 1 });
    expect(first).toMatchObject({ hasMore: true });
    expect(first.events.map((e) => e.data.order_total)).toEqual(["150.00"]);
    const second = await poll(admin, { cursor: first.cursor, maxEvents: 1 });
    expect(second).toMatchObject({ hasMore: false });
    expect(second.events.map((e) => e.data.order_total)).toEqual(["600.00"]);
  });

  it("never shows one company's events to another, from any cursor", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const made = await order(a.admin);
    // B's stream is its own: from the very start it has nothing of A's.
    const fromStart = await poll(b.admin, { cursor: "0" });
    expect(fromStart.events).toEqual([]);
    expect(fromStart.cursor).toBe("0");
    // A cursor from A's stream is ahead of B's, so it is refused, not used.
    const aHead = (await poll(a.admin, { cursor: null })).cursor;
    expect(errorOf(await rpc(b.admin, "events/poll", { name: "order.created", cursor: aHead }))?.code).toBe(-32602);
    expect((await poll(a.admin, { cursor: "0" })).events.map((e) => e.data.order_no)).toEqual([made.order_no]);
  });

  it("says truncated when maxAgeMs skips events", async () => {
    const { admin } = await newCompany();
    await order(admin);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const answer = await poll(admin, { cursor: "0", maxAgeMs: 1 });
    expect(answer).toMatchObject({ events: [], truncated: true });
  });

  it("refuses an unknown event, wrong arguments and a cursor it never gave", async () => {
    const { admin } = await newCompany();
    expect(errorOf(await rpc(admin, "events/poll", { name: "order.deleted", cursor: null }))).toMatchObject({ code: EVENT_ERRORS.NotFound, data: { kind: "event" } });
    expect(errorOf(await rpc(admin, "events/poll", { name: "order.created", arguments: { org_id: "other" } }))?.code).toBe(-32602);
    expect(errorOf(await rpc(admin, "events/poll", { name: "order.created", cursor: "abc" }))?.code).toBe(-32602);
    expect(errorOf(await rpc(admin, "events/poll", { name: "order.created", cursor: "999999" }))?.code).toBe(-32602);
  });
});

// ====================================================== events/subscribe

describe("events/subscribe", () => {
  it("verifies the endpoint first, with a signed challenge, then subscribes", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    const secret = newSecret();
    const sub = await subscribe(admin, url, secret);
    expect(sub.id).toMatch(/^sub_[0-9a-f]{32}$/);
    expect(sub).toMatchObject({ truncated: false });
    expect(Date.parse(sub.refreshBefore) - Date.now()).toBeGreaterThan(24 * 3_600_000 - 60_000);

    const [challenge, ...rest] = controlsAt(url);
    expect(rest).toEqual([]);
    expect(JSON.parse(challenge!.body)).toMatchObject({ type: "verification", challenge: expect.any(String) });
    expect(challenge!.headers.get("webhook-id")).toMatch(/^msg_verification_[0-9a-f]{32}$/);
    expect(challenge!.headers.get("X-MCP-Subscription-Id")).toBe(sub.id);
    expect(challenge!.redirect).toBe("manual");
    expect(await signedWith(secret, challenge!)).toBe(true);
  });

  it("refreshes the same subscription for the same key, without a second challenge", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    const secret = newSecret();
    const first = await subscribe(admin, url, secret);
    const again = await subscribe(admin, url, secret);
    expect(again.id).toBe(first.id);
    expect(again.deliveryStatus).toEqual({ active: true, lastDeliveryAt: null, lastError: null });
    expect(controlsAt(url)).toHaveLength(1);
    // Another person's subscription to the same URL is a different one, and
    // their endpoint consent is asked for again.
    const other = await subscribe(await signedUp("member", admin.orgId), url, secret);
    expect(other.id).not.toBe(first.id);
    expect(controlsAt(url)).toHaveLength(2);
  });

  it("refuses an endpoint that doesn't echo the challenge, or fails", async () => {
    const { admin } = await newCompany();
    const wrong = hookUrl();
    answers.set(hostOf(wrong), () => Response.json({ challenge: "something else" }));
    const failing = hookUrl();
    answers.set(hostOf(failing), () => new Response("no", { status: 500 }));
    const redirecting = hookUrl();
    answers.set(hostOf(redirecting), () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/" } }));
    for (const [url, reason] of [[wrong, "challenge_failed"], [failing, "http_5xx"], [redirecting, "http_4xx"]] as const) {
      const answer = await rpc(admin, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret: newSecret() } });
      expect(errorOf(answer), url).toMatchObject({ code: EVENT_ERRORS.CallbackEndpointError, data: { reason } });
    }
    // The redirect was never followed.
    expect(hits.some((h) => h.url.includes("169.254"))).toBe(false);
  });

  it("refuses URLs that could reach a private network, before any POST", async () => {
    const { admin } = await newCompany();
    const privateName = hookUrl("inside");
    dns.set(hostOf(privateName), "10.1.2.3");
    const mapped = hookUrl("mapped");
    dns.set(hostOf(mapped), "::ffff:127.0.0.1");
    const missing = hookUrl("missing");
    dns.set(hostOf(missing), "NXDOMAIN");
    const refused = [
      "http://hooks.receiver.dev/mcp",
      "https://10.0.0.1/mcp",
      "https://[::1]/mcp",
      "https://localhost/mcp",
      "https://box.internal/mcp",
      "https://hooks.receiver.dev:8443/mcp",
      "https://user:pass@hooks.receiver.dev/mcp",
      "not a url",
      privateName,
      mapped,
      missing,
    ];
    for (const url of refused) {
      const answer = await rpc(admin, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret: newSecret() } });
      expect(errorOf(answer)?.code, url).toBe(-32602);
    }
    expect(hits).toEqual([]);
  });

  it("refuses a bad secret, another delivery mode and an unknown event", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    for (const secret of ["my-secret", newSecret(16), newSecret(65), "whsec_not*base64"]) {
      const answer = await rpc(admin, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url, secret } });
      expect(errorOf(answer)?.code, secret).toBe(-32602);
    }
    const poll = await rpc(admin, "events/subscribe", { name: "order.created", delivery: { mode: "push", url, secret: newSecret() } });
    expect(errorOf(poll)).toMatchObject({ code: EVENT_ERRORS.Unsupported, data: { feature: "deliveryMode", value: "push" } });
    const unknown = await rpc(admin, "events/subscribe", { name: "order.deleted", delivery: { mode: "webhook", url, secret: newSecret() } });
    expect(errorOf(unknown)).toMatchObject({ code: EVENT_ERRORS.NotFound });
    expect(hits).toEqual([]);
  });

  it("grants at most a day, at least five minutes, and never no expiry", async () => {
    const { admin } = await newCompany();
    const lasts = async (ttlMs: number | null) => {
      const sub = await subscribe(admin, hookUrl(), newSecret(), { ttlMs });
      return Date.parse(sub.refreshBefore) - Date.now();
    };
    const minute = 60_000;
    expect(await lasts(1_000)).toBeGreaterThan(4 * minute);
    expect(await lasts(1_000)).toBeLessThanOrEqual(5 * minute);
    expect(await lasts(7 * 24 * 60 * minute)).toBeLessThanOrEqual(24 * 60 * minute);
    expect(await lasts(null)).toBeLessThanOrEqual(24 * 60 * minute);
    expect(await lasts(30 * minute)).toBeLessThanOrEqual(30 * minute);
  });

  it("limits how many subscriptions one person may have", async () => {
    const { admin } = await newCompany();
    for (let i = 0; i < 10; i++) await subscribe(admin, hookUrl(), newSecret());
    const eleventh = await rpc(admin, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: hookUrl(), secret: newSecret() } });
    expect(errorOf(eleventh)).toMatchObject({ code: EVENT_ERRORS.ResourceExhausted, data: { limit: "subscriptions_per_user", max: 10 } });
  });
});

// ============================================================== delivery

describe("webhook delivery", () => {
  it("POSTs a signed order.created to the company's subscriber, and only there", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const [urlA, urlB] = [hookUrl("a"), hookUrl("b")];
    const [secretA, secretB] = [newSecret(), newSecret()];
    const subA = await subscribe(a.admin, urlA, secretA);
    await subscribe(b.admin, urlB, secretB);

    const made = await order(a.admin);
    expect(await publishEvents(envelopeOf(a.admin))).toMatchObject({ delivered: 1, failed: 0 });
    expect(await publishEvents(envelopeOf(b.admin))).toMatchObject({ delivered: 0 });

    const [hit, ...more] = eventsAt(urlA);
    expect(more).toEqual([]);
    const body = JSON.parse(hit!.body) as { eventId: string; name: string; data: Record<string, unknown>; cursor: string; timestamp: string };
    expect(body).toMatchObject({ name: "order.created", data: { order_no: made.order_no, order_total: "300.00" } });
    expect(Object.keys(body).sort()).toEqual(["cursor", "data", "eventId", "name", "timestamp"]);
    // Standard Webhooks headers, and the subscription's ID.
    expect(hit!.headers.get("webhook-id")).toBe(body.eventId);
    expect(hit!.headers.get("X-MCP-Subscription-Id")).toBe(subA.id);
    expect(hit!.headers.get("content-type")).toBe("application/json");
    expect(Math.abs(Number(hit!.headers.get("webhook-timestamp")) - Date.now() / 1000)).toBeLessThan(60);
    expect(await signedWith(secretA, hit!)).toBe(true);
    expect(await signedWith(secretB, hit!)).toBe(false);
    // B's subscriber heard nothing but its own challenge.
    expect(eventsAt(urlB)).toEqual([]);
  });

  it("ignores a duplicate: the same work twice, or at once, POSTs each event once", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret());
    await order(admin);
    await order(admin);
    // Two copies of the queue message, handled at the same moment.
    await Promise.all([publishEvents(envelopeOf(admin)), publishEvents(envelopeOf(admin))]);
    // And a late third copy.
    expect(await publishEvents(envelopeOf(admin))).toMatchObject({ delivered: 0 });
    const ids = eventsAt(url).map((h) => h.headers.get("webhook-id"));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("moves the subscription's cursor once everything up to it is delivered", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    const secret = newSecret();
    const start = await subscribe(admin, url, secret);
    await order(admin);
    await publishEvents(envelopeOf(admin));
    const head = (await poll(admin, { cursor: null })).cursor;
    expect(Number(head)).toBeGreaterThan(Number(start.cursor));
    const refreshed = await subscribe(admin, url, secret);
    expect(refreshed.cursor).toBe(head);
    expect(refreshed.deliveryStatus).toMatchObject({ active: true, lastError: null, lastDeliveryAt: expect.any(String) });
  });

  it("sends only what passes the subscription's filter", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret(), { arguments: { min_total: 500 } });
    await order(admin, 1); // 150.00
    await order(admin, 4); // 600.00
    await publishEvents(envelopeOf(admin));
    expect(eventsAt(url).map((h) => (JSON.parse(h.body) as { data: { order_total: string } }).data.order_total)).toEqual(["600.00"]);
  });

  it("retries a failing endpoint later, in a delayed message, and gives up at once on 410", async () => {
    const { admin } = await newCompany();
    const failing = hookUrl("down");
    const gone = hookUrl("gone");
    const secret = newSecret();
    await subscribe(admin, failing, secret);
    await subscribe(admin, gone, secret);
    answers.set(hostOf(failing), () => new Response("busy", { status: 503 }));
    answers.set(hostOf(gone), () => new Response("gone", { status: 410 }));
    await order(admin);

    expect(await publishEvents(envelopeOf(admin))).toMatchObject({ delivered: 0, failed: 1, dropped: 1 });
    // The retry is a new message, delayed until it is due (30 seconds).
    expect(sends).toHaveBeenCalledWith({ tenant: envelopeOf(admin) }, { delaySeconds: expect.any(Number) });
    const delay = (sends.mock.calls.at(-1)![1] as { delaySeconds: number }).delaySeconds;
    expect(delay).toBeGreaterThanOrEqual(25);
    expect(delay).toBeLessThanOrEqual(30);
    // Asked again before it is due, nothing is sent: not to either endpoint.
    expect(await publishEvents(envelopeOf(admin))).toMatchObject({ delivered: 0, failed: 0 });
    expect(eventsAt(failing)).toHaveLength(1);
    expect(eventsAt(gone)).toHaveLength(1);
    // The failure shows on the next refresh; the 410 one has moved on.
    const status = await subscribe(admin, failing, secret);
    expect(status.deliveryStatus).toMatchObject({ active: true, lastError: "http_5xx", failedSince: expect.any(String) });
    const head = (await poll(admin, { cursor: null })).cursor;
    expect((await subscribe(admin, gone, secret)).cursor).toBe(head);
    expect(status.cursor).not.toBe(head);
  });

  it("checks the address again before each POST", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret());
    // The name now points inside a network (DNS rebinding).
    dns.set(hostOf(url), "127.0.0.1");
    await order(admin);
    expect(await publishEvents(envelopeOf(admin))).toMatchObject({ delivered: 0, dropped: 1 });
    expect(eventsAt(url)).toEqual([]);
  });

  it("stops delivering to someone who has left the company, and tells their endpoint", async () => {
    const { admin } = await newCompany();
    const leaver = await signedUp("member", admin.orgId);
    const url = hookUrl();
    const secret = newSecret();
    const sub = await subscribe(leaver, url, secret);
    await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(leaver.userId, leaver.orgId).run();
    await order(admin);

    expect(await publishEvents(envelopeOf(admin))).toMatchObject({ delivered: 0, removedUsers: 1 });
    expect(eventsAt(url)).toEqual([]);
    const terminated = controlsAt(url).filter((h) => JSON.parse(h.body).type === "terminated");
    expect(terminated).toHaveLength(1);
    expect(JSON.parse(terminated[0]!.body)).toEqual({ type: "terminated", error: { code: -32024, message: "Forbidden", data: { reason: "Access revoked" } } });
    expect(terminated[0]!.headers.get("X-MCP-Subscription-Id")).toBe(sub.id);
    expect(await signedWith(secret, terminated[0]!)).toBe(true);
    expect((await companyEventsOf(admin).forDelivery(admin.orgId)).map((s) => s.id)).not.toContain(sub.id);
  });

  it("checks each subscriber again before every POST: removed during a run, the rest of the run sends them nothing (step 16)", async () => {
    const { admin } = await newCompany();
    const leaver = await signedUp("member", admin.orgId);
    const url = hookUrl();
    const secret = newSecret();
    await subscribe(leaver, url, secret);
    await order(admin);
    await order(admin);
    // The first delivery reaches the endpoint; while it is being answered,
    // the subscriber is removed from the company.
    // (The fake web awaits what a receiver returns, so the removal is done
    // before the consumer moves on.)
    const removeThenAnswer = async (body: Record<string, unknown>) => {
      if (!("type" in body)) await env.DB.prepare("DELETE FROM member WHERE userId = ? AND organizationId = ?").bind(leaver.userId, leaver.orgId).run();
      return echo(body);
    };
    answers.set(hostOf(url), removeThenAnswer as unknown as (body: Record<string, unknown>) => Response);
    const summary = await publishEvents(envelopeOf(admin));
    expect(summary).toMatchObject({ delivered: 1, removedUsers: 1 });
    expect(eventsAt(url)).toHaveLength(1);
    expect(controlsAt(url).filter((h) => JSON.parse(h.body).type === "terminated")).toHaveLength(1);
  });

  it("stops at once after events/unsubscribe, which only the subscriber can do", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret());
    const unsubscribe = (who: Identity) => rpc(who, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } });
    // A colleague can't end it: to them, there is no such subscription.
    expect(errorOf(await unsubscribe(await signedUp("admin", admin.orgId)))).toMatchObject({ code: EVENT_ERRORS.NotFound, data: { kind: "subscription" } });
    const ended = await unsubscribe(admin);
    expect(ended.error).toBeUndefined();
    expect(ended.result).toMatchObject({ resultType: "complete" });
    await order(admin);
    await publishEvents(envelopeOf(admin));
    expect(eventsAt(url)).toEqual([]);
    expect(errorOf(await unsubscribe(admin))?.code).toBe(EVENT_ERRORS.NotFound);
  });

  it("handles a queue batch once per company, and acknowledges a message that isn't ours", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret());
    await order(admin);
    const tenant = envelopeOf(admin);
    const batch = createMessageBatch(EVENT_QUEUE, [{ tenant }, { tenant }, { hello: "world" }].map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
    const ctx = createExecutionContext();
    await worker.queue(batch);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["m0", "m1", "m2"]);
    expect(result.retryMessages).toEqual([]);
    expect(eventsAt(url)).toHaveLength(1);
  });
});

// ============================================= webhook security (step 16)

describe("webhook security (SECURITY.md, risk 4)", () => {
  it("signs with both secrets for an hour after the secret changes, then only with the new one", async () => {
    const { admin } = await newCompany();
    const url = hookUrl();
    const [oldSecret, newer] = [newSecret(), newSecret()];
    const first = await subscribe(admin, url, oldSecret);
    // The subscriber sends the same subscription with a new secret: the same
    // subscription, no second challenge.
    expect((await subscribe(admin, url, newer)).id).toBe(first.id);
    expect(controlsAt(url)).toHaveLength(1);

    await order(admin);
    await publishEvents(envelopeOf(admin));
    const [during] = eventsAt(url);
    // A receiver still on the old secret, and one already on the new, both accept it.
    expect(await signedWith(newer, during!)).toBe(true);
    expect(await signedWith(oldSecret, during!)).toBe(true);

    // An hour later (moved on in the object, not waited for): the old secret is gone.
    await runInDurableObject(companyEventsOf(envelopeOf(admin)), (_instance, state) => {
      state.storage.sql.exec("UPDATE subscriptions SET old_secret_until = ?", Date.now() - 1);
    });
    await order(admin);
    await publishEvents(envelopeOf(admin));
    const after = eventsAt(url)[1];
    expect(await signedWith(newer, after!)).toBe(true);
    expect(await signedWith(oldSecret, after!)).toBe(false);
  });

  it("writes each subscription to the audit log, without its URL or secret", async () => {
    const audit = vi.spyOn(env.AUDIT, "send").mockResolvedValue(undefined as never);
    const { admin } = await newCompany();
    const url = hookUrl();
    const secret = newSecret();
    await subscribe(admin, url, secret);
    expect((await rpc(admin, "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url } })).error).toBeUndefined();

    const lines = audit.mock.calls
      .map(([message]) => message as AuditMessage)
      .filter((line) => line.tenant.userId === admin.userId && line.action.startsWith("events/"));
    expect(lines.map((l) => [l.action, l.result])).toEqual([["events/subscribe", "ok"], ["events/unsubscribe", "ok"]]);
    expect(lines.every((l) => l.tenant.orgId === admin.orgId)).toBe(true);
    const text = JSON.stringify(audit.mock.calls);
    expect(text).not.toContain(hostOf(url));
    expect(text).not.toContain(secret.slice("whsec_".length, 20));
  });
});

describe("from the tool to the endpoint, through the real local queue", () => {
  it("delivers a new order to a subscriber in the background", async () => {
    sends.mockRestore();
    const { admin } = await newCompany();
    const url = hookUrl();
    await subscribe(admin, url, newSecret());
    const made = await order(admin);
    await vi.waitFor(() => expect(eventsAt(url)).toHaveLength(1), { timeout: 20_000, interval: 500 });
    expect(JSON.parse(eventsAt(url)[0]!.body)).toMatchObject({ name: "order.created", data: { order_no: made.order_no } });
  });
});
