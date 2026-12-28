import { describe, expect, it } from "vitest";
import { describePlan, PAID_STATUSES, planOfLookupKey, PLANS } from "../../src/plans";
import { verifyStripeSignature } from "../../src/stripe";

// The Stripe webhook's first gate (step 20): a request is believed only if
// Stripe signed it, with this server's endpoint secret, recently. These tests
// sign bodies themselves the way Stripe does, so they need no network.

const SECRET = "unit-test-only-webhook-secret-not-a-secret";
const NOW = 1_800_000_000;
const BODY = JSON.stringify({ id: "evt_1", type: "checkout.session.completed" });

async function sign(secret: string, timestamp: number, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${body}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("verifyStripeSignature", () => {
  it("accepts a body signed with the secret, just now", async () => {
    const header = `t=${NOW},v1=${await sign(SECRET, NOW, BODY)}`;
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW)).toBe(true);
    // Stripe also sends a v0 signature in test mode; it is ignored.
    expect(await verifyStripeSignature(SECRET, BODY, `${header},v0=abc`, NOW + 60)).toBe(true);
  });

  it("accepts any of several v1 signatures, as while a secret is being rolled", async () => {
    const header = `t=${NOW},v1=${await sign("an-older-secret", NOW, BODY)},v1=${await sign(SECRET, NOW, BODY)}`;
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW)).toBe(true);
  });

  it("refuses another secret's signature", async () => {
    const header = `t=${NOW},v1=${await sign("someone-elses-secret", NOW, BODY)}`;
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW)).toBe(false);
  });

  it("refuses a body changed after signing (a company swapped in, say)", async () => {
    const header = `t=${NOW},v1=${await sign(SECRET, NOW, BODY)}`;
    expect(await verifyStripeSignature(SECRET, BODY.replace("evt_1", "evt_2"), header, NOW)).toBe(false);
  });

  it("refuses a signature older or newer than five minutes (a replayed request)", async () => {
    const header = `t=${NOW},v1=${await sign(SECRET, NOW, BODY)}`;
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW + 301)).toBe(false);
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW - 301)).toBe(false);
    expect(await verifyStripeSignature(SECRET, BODY, header, NOW + 300)).toBe(true);
  });

  it("refuses a missing or malformed header, and an empty secret", async () => {
    const good = await sign(SECRET, NOW, BODY);
    for (const header of [null, "", `v1=${good}`, `t=${NOW}`, `t=now,v1=${good}`, `t=${NOW},v1=${good.slice(0, 63)}`, `t=${NOW},v1=${good.toUpperCase()}`]) {
      expect(await verifyStripeSignature(SECRET, BODY, header, NOW), String(header)).toBe(false);
    }
    expect(await verifyStripeSignature("", BODY, `t=${NOW},v1=${good}`, NOW)).toBe(false);
  });
});

describe("the plans", () => {
  it("cost more as they allow more, and Free allows no reports", () => {
    expect(PLANS.free.usdPerMonth).toBe(0);
    expect(PLANS.free.limits.report_months).toBe(0);
    expect(PLANS.pro.usdPerMonth).toBeLessThan(PLANS.team.usdPerMonth);
    for (const kind of ["calls", "report_months", "import_rows"] as const) {
      expect(PLANS.free.limits[kind]).toBeLessThan(PLANS.pro.limits[kind]);
      expect(PLANS.pro.limits[kind]).toBeLessThan(PLANS.team.limits[kind]);
    }
  });

  it("knows its own Stripe prices and no others", () => {
    expect(planOfLookupKey("stockroom_pro_monthly")).toBe("pro");
    expect(planOfLookupKey("stockroom_team_monthly")).toBe("team");
    expect(planOfLookupKey("someone_elses_price")).toBeNull();
    expect(planOfLookupKey(null)).toBeNull();
  });

  it("keeps a paid plan only while the subscription is paid or being retried", () => {
    expect([...PAID_STATUSES].sort()).toEqual(["active", "past_due", "trialing"]);
  });

  it("describes each plan in one line", () => {
    expect(describePlan(PLANS.pro)).toBe("Pro ($29 a month): 10,000 tool calls, 24 report-months and 5,000 imported rows a month");
    expect(describePlan(PLANS.free)).toContain("no sales reports");
  });
});
