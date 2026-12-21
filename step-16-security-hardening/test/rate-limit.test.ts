import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateOf, WRITE_LIMIT, WRITE_WINDOW_MS } from "../src/user-state";
import { callTool, connectAs, newIdentity, textOf, type Identity } from "./helpers";

// The per-user rate limit (src/user-state.ts): at most 20 write-tool calls
// per user per minute, counted in the user's own UserState Durable Object.

// Moves every recorded call `ms` into the past, as if that much time had
// gone by. (Tests can't wait a real minute; the object reads Date.now().)
async function timePasses(who: Identity, ms: number): Promise<void> {
  await runInDurableObject(userStateOf(who), (_instance, state) => {
    state.storage.sql.exec("UPDATE write_calls SET at = at - ?", ms);
  });
}

// Uses up a user's whole limit, straight on the object.
async function useUpLimit(who: Identity): Promise<void> {
  const stub = userStateOf(who);
  for (let i = 0; i < WRITE_LIMIT; i++) expect((await stub.takeWriteSlot()).allowed).toBe(true);
}

describe("the count itself, in the Durable Object", () => {
  it("lets exactly 20 of 25 truly simultaneous calls through", async () => {
    // All 25 are sent before any answer comes back. A count that was read,
    // then written in a separate step (KV, or a database without a lock),
    // would let more than 20 through; the object runs one call at a time.
    const stub = userStateOf(newIdentity("member"));
    const slots = await Promise.all(Array.from({ length: 25 }, () => stub.takeWriteSlot()));
    expect(slots.filter((s) => s.allowed)).toHaveLength(WRITE_LIMIT);
    const refused = slots.filter((s) => !s.allowed);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r).toEqual({ allowed: false, retryAfterSeconds: expect.any(Number) });
    for (const r of refused) if (!r.allowed) expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(59);
    // The remaining count goes down to 0 on the 20th.
    expect(slots.filter((s) => s.allowed).map((s) => (s.allowed ? s.remaining : -1)).sort((a, b) => a - b)[0]).toBe(0);
  });

  it("slides: a slot frees up when the oldest call is a minute old, not at the start of a minute", async () => {
    const me = newIdentity("member");
    const stub = userStateOf(me);
    await useUpLimit(me);

    // 50 seconds later: still full, and the wait is about 10 seconds.
    await timePasses(me, 50_000);
    const waiting = await stub.takeWriteSlot();
    expect(waiting.allowed).toBe(false);
    if (!waiting.allowed) expect(waiting.retryAfterSeconds).toBeGreaterThanOrEqual(9);
    if (!waiting.allowed) expect(waiting.retryAfterSeconds).toBeLessThanOrEqual(10);

    // Past the minute: the old calls leave the window and slots come back.
    await timePasses(me, 11_000);
    expect((await stub.takeWriteSlot()).allowed).toBe(true);
  });

  it("forgets calls older than the window, so they take no space", async () => {
    const me = newIdentity("member");
    await useUpLimit(me);
    await timePasses(me, WRITE_WINDOW_MS + 1);
    await userStateOf(me).takeWriteSlot();
    const rows = await runInDurableObject(userStateOf(me), (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM write_calls").one().n);
    expect(rows).toBe(1);
  });

  it("counts each user on their own, also within one company", async () => {
    const busy = newIdentity("member");
    const colleague = newIdentity("member", busy.orgId);
    await useUpLimit(busy);
    expect((await userStateOf(busy).takeWriteSlot()).allowed).toBe(false);
    expect((await userStateOf(colleague).takeWriteSlot()).allowed).toBe(true);
  });
});

// A call that passes each write tool's input schema, so the handler runs.
// A new write tool fails the coverage test below until it has a call here.
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] },
  update_company_settings: { currency: "USD" },
  update_company_playbook: { monthly_target: 100000 },
  invite_member: { email: "someone@example.com" },
  remove_member: { email: "someone@example.com" },
  add_policy_document: { document_id: "delivery", text: "# Delivery rules\n\n1. Orders confirmed before noon ship the same day." },
  add_to_draft: { lines: [{ product_id: 1, quantity: 1 }] },
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-01,someone@example.com,Tea,1,10" },
  start_sales_report: { year: 2025 },
  approve_report: { run_id: "00000000-0000-4000-8000-000000000000" },
  generate_sales_report: { from: "2025-01", to: "2025-02" },
};

describe("every write tool checks the limit first", () => {
  it("covers every tool that isn't marked read-only", async () => {
    const { tools } = await (await connectAs(newIdentity("admin"))).listTools();
    const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writes.sort()).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it.each(Object.keys(WRITE_CALLS))("%s refuses the 21st call in a minute with when to try again", async (tool) => {
    const me = newIdentity("admin");
    await useUpLimit(me);
    const refused = await callTool(me, tool, WRITE_CALLS[tool]);
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Rate limit reached");
    expect(textOf(refused)).toContain("Nothing was changed");
    expect(textOf(refused)).toMatch(/Wait \d+ seconds?/);
  });

  it("counts a write tool's own calls: the 21st clear_draft in a minute is refused", async () => {
    const me = newIdentity("member");
    for (let i = 0; i < WRITE_LIMIT; i++) expect((await callTool(me, "clear_draft")).isError, `call ${i + 1}`).toBeFalsy();
    expect(textOf(await callTool(me, "clear_draft"))).toContain("Rate limit reached");
  });

  it("changes nothing when it refuses, and leaves the reading tools working", async () => {
    const me = newIdentity("member");
    // A draft with a customer in it, then the limit used up.
    await userStateOf(me).setDraft({ customer_id: 5 });
    await useUpLimit(me);
    expect(textOf(await callTool(me, "clear_draft"))).toContain("Rate limit reached");
    // The draft is still there, and view_draft still works: reads are counted
    // on their own (60 a minute, test/audit.test.ts), apart from writes.
    const seen = await callTool(me, "view_draft");
    expect(seen.isError).toBeFalsy();
    expect(seen.structuredContent).toMatchObject({ customer_id: 5 });
  });
});
