import { env } from "cloudflare:workers";
import { PLANS, type PaidPlanId } from "./plans";

// Stripe (step 20): the only file that reads the Stripe secrets
// (ARCHITECTURE.md, rule 4) and the only one that talks to Stripe.
//
// Two jobs:
// 1. Create a Checkout session: the page on Stripe's own site where the
//    person pays. Stockroom never sees a card, and no payment form is ever
//    shown inside the chat (book lessons 17.9 and 20.15).
// 2. Check that a webhook request really comes from Stripe, by its
//    Stripe-Signature header, before the server believes a word of it.
//
// Stripe's REST API is plain HTTPS with form-encoded bodies, so fetch() is
// enough and the Worker needs no Stripe package. Requests use the API version
// the Stripe account is set to; NOTES.md says which.
//
// Test mode only: the keys are sk_test_ keys from a bootcamp-only Stripe
// account, and a live key is refused below.
//
// BILLING_API picks where the calls go: "stripe" (the real Stripe API, test
// mode) or "test" (no network: a made-up Checkout session, for the tests,
// like EMBEDDINGS=test for the embedder).

const API = "https://api.stripe.com/v1";

// How old a signed webhook may be before it is refused, so a request someone
// recorded can't be replayed later. Stripe's own libraries use 5 minutes.
const SIGNATURE_TOLERANCE_SECONDS = 300;

// A failure the caller can explain: what went wrong, in words, never a key.
export class StripeError extends Error {}

function secretKey(): string {
  const key = env.STRIPE_SECRET_KEY;
  if (!key) throw new StripeError("Payments aren't set up on this server yet (no Stripe key).");
  // A live key would take real money. This server is for test mode only.
  if (!key.startsWith("sk_test_")) throw new StripeError("This server only runs Stripe in test mode, and its key is not a test key.");
  return key;
}

// The generated Env type only knows the value in cloudflare.config.ts
// ("stripe"); the tests set "test", so it is read as a plain string.
const useTestApi = (): boolean => (env.BILLING_API as string) === "test";

// One Stripe API call. Stripe's error message is passed on (it names the
// problem, never the key); the key itself only goes in the header.
async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string>): Promise<T> {
  const query = new URLSearchParams(params).toString();
  const response = await fetch(method === "GET" ? `${API}${path}?${query}` : `${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secretKey()}`,
      ...(method === "POST" && { "Content-Type": "application/x-www-form-urlencoded" }),
    },
    ...(method === "POST" && { body: query }),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: { message?: string } } & T;
  if (!response.ok) throw new StripeError(`Stripe refused the request (${response.status}): ${body.error?.message ?? "no reason given"}`);
  return body;
}

// The ID of a plan's monthly price, found by its lookup key, so no price ID
// has to be copied into the code (scripts/stripe-setup.ts made the prices).
async function priceIdOf(plan: PaidPlanId): Promise<string> {
  const lookupKey = PLANS[plan].lookupKey!;
  const { data } = await stripe<{ data: { id: string }[] }>("GET", "/prices", { "lookup_keys[]": lookupKey, active: "true", limit: "1" });
  const price = data[0];
  if (!price) throw new StripeError(`Stripe has no active price with the lookup key ${lookupKey}. Run \`npm run stripe:setup\` first.`);
  return price.id;
}

export interface CheckoutSession {
  readonly id: string;
  readonly url: string;
}

// A Checkout session for one plan, made on the server. It carries no company
// or user in its metadata on purpose: the webhook finds the company from our
// own record of this session's ID (billing_checkout_sessions), never from
// anything inside the event.
export async function createCheckoutSession(options: {
  plan: PaidPlanId;
  customer: string | null;
  successUrl: string;
  cancelUrl: string;
}): Promise<CheckoutSession> {
  if (useTestApi()) {
    const id = `cs_test_${crypto.randomUUID().replaceAll("-", "")}`;
    return { id, url: `https://checkout.stripe.com/c/pay/${id}` };
  }
  const params: Record<string, string> = {
    mode: "subscription",
    "line_items[0][price]": await priceIdOf(options.plan),
    "line_items[0][quantity]": "1",
    success_url: options.successUrl,
    cancel_url: options.cancelUrl,
  };
  // A company that has paid before keeps its Stripe customer, so its
  // invoices stay in one place.
  if (options.customer) params.customer = options.customer;
  const session = await stripe<{ id?: unknown; url?: unknown }>("POST", "/checkout/sessions", params);
  if (typeof session.id !== "string" || typeof session.url !== "string") throw new StripeError("Stripe returned a Checkout session without an ID or a link.");
  return { id: session.id, url: session.url };
}

// ------------------------------------------------------------ the webhook

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Whether `payload` was signed with `secret`, by Stripe's scheme: the header
// is "t=<unix time>,v1=<hex HMAC-SHA256 of '<t>.<payload>'>" (more than one
// v1 while a secret is being rolled). The time must be within the tolerance,
// and the comparison takes the same time whatever the bytes, so it can't be
// guessed one character at a time. Exported for test/unit/stripe.test.ts.
export async function verifyStripeSignature(
  secret: string,
  payload: string,
  header: string | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!secret || !header || header.length > 2_000) return false;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of header.split(",")) {
    const [name, value] = part.split("=", 2).map((s) => s?.trim());
    if (name === "t" && value && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    if (name === "v1" && value && /^[0-9a-f]{64}$/.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) return false;
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expected = encoder.encode(hex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${payload}`))));
  return signatures.some((given) => {
    const bytes = encoder.encode(given);
    return bytes.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(bytes, expected);
  });
}

// The same check with this server's webhook secret.
export async function isFromStripe(payload: string, header: string | null): Promise<boolean> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  // No secret set means nothing can be verified, so nothing is believed.
  if (!secret) return false;
  return verifyStripeSignature(secret, payload, header);
}
