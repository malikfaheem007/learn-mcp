// Sets up Stripe (test mode) for Stockroom's plans (step 20):
//
//   npm run stripe:setup               the products and monthly prices
//   npm run stripe:setup -- --webhook  also production's webhook endpoint
//
// Safe to run again: a price is found by its lookup key (src/plans.ts) and
// only made if it is missing, and a webhook endpoint for the same URL is never
// made twice.
//
// It reads STRIPE_SECRET_KEY from the git-ignored .dev.vars and refuses
// anything but a test key. It prints IDs and names only, never a key. The
// webhook's signing secret (whsec_...) is shown by Stripe once, when the
// endpoint is made, so it goes straight into .dev.vars, not the screen: copy
// it from there into `npx cf workers secrets update STRIPE_WEBHOOK_SECRET`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ENVIRONMENTS } from "../environments.ts";
import { PAID_PLAN_IDS, PLANS } from "../src/plans.ts";

const DEV_VARS = ".dev.vars";
const API = "https://api.stripe.com/v1";
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];

function readDevVar(name: string): string {
  if (!existsSync(DEV_VARS)) return "";
  const line = readFileSync(DEV_VARS, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim() : "";
}

function writeDevVar(name: string, value: string): void {
  const text = existsSync(DEV_VARS) ? readFileSync(DEV_VARS, "utf8") : "";
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`${name}=`));
  if (at >= 0) lines[at] = `${name}=${value}`;
  else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${name}=${value}`);
  writeFileSync(DEV_VARS, lines.join("\n").replace(/\n?$/, "\n"));
}

const key = readDevVar("STRIPE_SECRET_KEY");
if (!key) {
  console.error(`No STRIPE_SECRET_KEY in ${DEV_VARS}. Paste your Stripe TEST secret key (sk_test_...) there yourself first.`);
  process.exit(1);
}
if (!key.startsWith("sk_test_")) {
  console.error("STRIPE_SECRET_KEY is not a test key (sk_test_...). This bootcamp uses Stripe in test mode only.");
  process.exit(1);
}

async function stripe<T>(method: "GET" | "POST", path: string, params: Record<string, string | string[]> = {}): Promise<T> {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) for (const v of [value].flat()) body.append(name, v);
  const response = await fetch(method === "GET" ? `${API}${path}?${body}` : `${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(method === "POST" && { "Content-Type": "application/x-www-form-urlencoded" }) },
    ...(method === "POST" && { body }),
  });
  const json = (await response.json()) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(`Stripe ${method} ${path} failed (${response.status}): ${json.error?.message ?? "no reason given"}`);
  return json;
}

// 1. One product and one monthly price per paid plan.
for (const id of PAID_PLAN_IDS) {
  const plan = PLANS[id];
  const lookupKey = plan.lookupKey!;
  const found = await stripe<{ data: { id: string; unit_amount: number }[] }>("GET", "/prices", { "lookup_keys[]": lookupKey, active: "true" });
  const existing = found.data[0];
  if (existing) {
    const same = existing.unit_amount === plan.usdPerMonth * 100;
    console.log(`${plan.name}: price ${existing.id} already exists (${lookupKey})${same ? "" : ` but costs ${existing.unit_amount / 100} USD, not ${plan.usdPerMonth}: change it in Stripe's dashboard`}.`);
    continue;
  }
  const product = await stripe<{ id: string }>("POST", "/products", {
    name: `Stockroom ${plan.name}`,
    description: `Stockroom sales assistant, ${plan.name} plan (bootcamp, test mode).`,
  });
  const price = await stripe<{ id: string }>("POST", "/prices", {
    product: product.id,
    currency: "usd",
    unit_amount: String(plan.usdPerMonth * 100),
    "recurring[interval]": "month",
    lookup_key: lookupKey,
    nickname: `${plan.name} monthly`,
  });
  console.log(`${plan.name}: made product ${product.id} and price ${price.id} (${lookupKey}, ${plan.usdPerMonth} USD a month).`);
}

// 2. Production's webhook endpoint, if asked for.
if (process.argv.includes("--webhook")) {
  const url = `${ENVIRONMENTS.production.url}/stripe/webhook`;
  const endpoints = await stripe<{ data: { id: string; url: string }[] }>("GET", "/webhook_endpoints", { limit: "100" });
  const existing = endpoints.data.find((e) => e.url === url);
  if (existing) {
    console.log(`Webhook endpoint ${existing.id} already exists for ${url}.`);
    console.log(
      readDevVar("STRIPE_WEBHOOK_SECRET")
        ? `${DEV_VARS} already has STRIPE_WEBHOOK_SECRET.`
        : `Stripe shows its signing secret only once. Reveal it in Stripe's dashboard (Developers -> Webhooks -> the endpoint) and paste it into ${DEV_VARS} yourself.`,
    );
  } else {
    const made = await stripe<{ id: string; secret?: string }>("POST", "/webhook_endpoints", {
      url,
      "enabled_events[]": EVENTS,
      description: "Stockroom step 20: plan changes (test mode)",
    });
    if (!made.secret) throw new Error("Stripe made the endpoint but returned no signing secret.");
    writeDevVar("STRIPE_WEBHOOK_SECRET", made.secret);
    console.log(`Made webhook endpoint ${made.id} for ${url} (${EVENTS.join(", ")}).`);
    console.log(`Its signing secret is in ${DEV_VARS} as STRIPE_WEBHOOK_SECRET (not printed).`);
  }
}
