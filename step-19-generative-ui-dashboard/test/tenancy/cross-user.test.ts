import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../../scripts/seed-my-company";
import { forTenant } from "../../src/db";
import { beginReport, yearPeriod } from "../../src/sales-report";
import { READ_LIMITS, userStateOf } from "../../src/user-state";
import { callWithToken, callWithTokenConfirmed, confirmationTokenOf, signedUp, textOf, tokenOf, type Identity, type ToolResult } from "../helpers";
import { withOwner } from "../owner-db";

// The cross-user suite: two people in the SAME company. The cross-tenant suite
// proves one company can't reach another's data; this one proves that inside
// a company, what belongs to one person stays theirs:
//
//   - the draft order (their UserState Durable Object, step 11)
//   - their rate limit (the same object)
//   - a confirmation token handed out to them (step 16)
//   - a sales report they started, until an admin publishes it (step 13)
//
// Alice and Bob are both members, signed up in the sign-in database, and
// every call goes through the real /mcp route with a real access token, as
// Claude or ChatGPT would send it. Every check has a positive control (Alice
// does see her own), because an empty answer is also what a broken query
// gives.

// A test that makes many calls, each one a new connection to Neon in
// Singapore, needs more than the default 30 seconds.
const LONG = 120_000;

let alice: Identity;
let bob: Identity;
let sugar: number; // a product of the company's catalog

// A fresh token per call: a token lasts five minutes.
const asAlice = async (tool: string, args: Record<string, unknown> = {}) => callWithToken(await tokenOf(alice), tool, args);
const asBob = async (tool: string, args: Record<string, unknown> = {}) => callWithToken(await tokenOf(bob), tool, args);
const linesOf = (r: ToolResult) => ((r.structuredContent?.lines as unknown[] | undefined) ?? []).length;

beforeAll(async () => {
  alice = await signedUp("member");
  bob = await signedUp("member", alice.orgId);
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, alice.orgId);
    await db.query("COMMIT");
  });
  const [row] = await withOwner(async (db) =>
    (await db.query<{ id: string }>("SELECT product_id::text AS id FROM products WHERE org_id = $1 AND name = 'Sugar 1kg'", [alice.orgId])).rows,
  );
  sugar = Number(row!.id);
});

describe("the draft order is each person's own", () => {
  it("shows Bob an empty draft while Alice has one", async () => {
    expect((await asAlice("add_to_draft", { lines: [{ product_id: sugar, quantity: 3 }] })).isError).toBeFalsy();
    expect(linesOf(await asAlice("view_draft"))).toBe(1); // positive control
    const bobs = await asBob("view_draft");
    expect(bobs.isError).toBeFalsy();
    expect(linesOf(bobs)).toBe(0);
  });

  it("lets Bob clear and submit only his own draft, never Alice's", async () => {
    await asAlice("add_to_draft", { lines: [{ product_id: sugar, quantity: 5 }] });
    await callWithTokenConfirmed(await tokenOf(bob), "clear_draft", {});
    const submitted = await asBob("submit_draft");
    expect(submitted.isError).toBe(true); // Bob's draft is empty
    expect(linesOf(await asAlice("view_draft"))).toBe(1);
  }, LONG);
});

describe("a confirmation is good only for the person it was given to", () => {
  it("refuses Alice's clear_draft token when Bob sends it, and Alice's draft stays", async () => {
    await asAlice("add_to_draft", { lines: [{ product_id: sugar, quantity: 2 }] });
    const first = await asAlice("clear_draft");
    const token = confirmationTokenOf(first);
    expect(token).toBeTruthy(); // the fallback's first call hands one out

    // Bob needs a draft of his own: clearing an empty draft asks for no
    // confirmation, so the token would never be checked.
    await asBob("add_to_draft", { lines: [{ product_id: sugar, quantity: 1 }] });
    const replayed = await asBob("clear_draft", { confirmation: token });
    expect(replayed.structuredContent?.cleared).not.toBe(true);
    expect(linesOf(await asBob("view_draft"))).toBe(1);
    expect(linesOf(await asAlice("view_draft"))).toBe(1);

    // Positive control: the same token from Alice herself works.
    const own = await asAlice("clear_draft", { confirmation: token });
    expect(own.structuredContent?.cleared).toBe(true);
    expect(linesOf(await asAlice("view_draft"))).toBe(0);
  }, LONG);
});

describe("rate limits are counted per person", () => {
  it("still serves Bob when Alice has used up her reads", async () => {
    // Alice's object, filled the way her own calls would fill it.
    for (let i = 0; i < READ_LIMITS.read; i++) await userStateOf(alice).takeReadSlot("read");
    expect((await userStateOf(alice).takeReadSlot("read")).allowed).toBe(false);

    const bobs = await asBob("view_draft");
    expect(bobs.isError, textOf(bobs)).toBeFalsy();
    expect((await userStateOf(bob).takeReadSlot("read")).allowed).toBe(true);
  });
});

describe("a report someone started is theirs until it is published", () => {
  it("answers Bob about Alice's report exactly as about an ID nobody has", async () => {
    const { reportId } = await forTenant({ orgId: alice.orgId, database: "HYPERDRIVE" }, (db) =>
      beginReport(db, alice.orgId, alice.userId, yearPeriod(2025)),
    { write: true });

    const unknown = await asBob("get_report_status", { run_id: crypto.randomUUID() });
    const hidden = await asBob("get_report_status", { run_id: reportId });
    expect(hidden.isError).toBe(true);
    // Any ID in the text is masked, so only the wording is compared.
    const masked = (r: ToolResult) => textOf(r).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>");
    expect(masked(hidden)).toBe(masked(unknown));
    expect(JSON.stringify(hidden)).not.toContain(alice.userId);

    // Positive control: Alice finds her own report.
    const own = await asAlice("get_report_status", { run_id: reportId });
    expect(own.isError, textOf(own)).toBeFalsy();
  });
});
