import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, SUBMIT_LOCK_MS, userStateOf, WRITE_WINDOW_MS, type UserState } from "../src/user-state";
import { callTool, newIdentity, type Identity } from "./helpers";

// The UserState alarm (src/user-state.ts): an object wakes itself, with no
// request arriving, to clear a draft nobody has changed for 24 hours, and
// deletes all of its storage once nothing is left.
//
// Tests can't wait a day, so they move the stored times into the past
// instead, as if the time had gone by (the object reads Date.now()). The
// drafts here hold made-up product IDs: the object never checks them.

const HOUR = 60 * 60_000;

// Moves the draft's last change `ms` into the past.
async function draftAges(who: Identity, ms: number): Promise<void> {
  await runInDurableObject(userStateOf(who), (_instance, state) => {
    state.storage.sql.exec("UPDATE draft SET updated_at = updated_at - ?", ms);
  });
}

// When the object's alarm is set for, or null if none.
const alarmOf = (who: Identity) => runInDurableObject(userStateOf(who), (_instance, state) => state.storage.getAlarm());

// The names of the object's own tables (none once its storage is deleted).
const tablesOf = (who: Identity) =>
  runInDurableObject(userStateOf(who), (_instance, state) =>
    state.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'")
      .toArray()
      .map((t) => t.name),
  );

// Runs the alarm's handler straight away, whether or not one is set: to run
// it a second time, as Cloudflare may when it retries.
const runAlarmHandler = (who: Identity) => runInDurableObject(userStateOf(who), (instance: UserState) => instance.alarm());

const startDraft = (who: Identity) => userStateOf(who).setDraft({ customer_id: 5, lines: [{ product_id: 7, quantity: 3 }] });

describe("the draft's clean-up alarm", () => {
  it("is set 24 hours after each change, and moves with every change", async () => {
    const me = newIdentity("member");
    expect(await alarmOf(me)).toBeNull();

    const before = Date.now();
    await startDraft(me);
    const first = await alarmOf(me);
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    // A change an hour later moves it: the 24 hours count from the last change.
    await draftAges(me, HOUR);
    await userStateOf(me).setDraft({ lines: [{ product_id: 8, quantity: 1 }] });
    expect(await alarmOf(me)).toBeGreaterThanOrEqual(first!);
  });

  it("clears a draft untouched for 24 hours, then deletes all of the object's storage", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    await draftAges(me, 25 * HOUR);

    expect(await runDurableObjectAlarm(userStateOf(me))).toBe(true);
    // Nothing is left, so the object keeps no tables and no alarm.
    expect(await tablesOf(me)).toEqual([]);
    expect(await alarmOf(me)).toBeNull();

    // The user can start again straight away: the tables come back.
    expect((await userStateOf(me).getDraft()).lines).toEqual([]);
    expect((await startDraft(me)).ok).toBe(true);
    expect((await userStateOf(me).getDraft()).lines).toEqual([{ product_id: 7, quantity: 3 }]);
  });

  it("keeps a draft changed within the last 24 hours, and sets itself again for when it will be stale", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    await draftAges(me, 23 * HOUR);
    const { updated_at } = await userStateOf(me).getDraft();

    expect(await runDurableObjectAlarm(userStateOf(me))).toBe(true);
    expect((await userStateOf(me).getDraft()).lines).toHaveLength(1);
    expect(await alarmOf(me)).toBe(updated_at! + DRAFT_TTL_MS);
  });

  it("can run twice and ends the same way (Cloudflare retries an alarm that fails)", async () => {
    const stale = newIdentity("member");
    await startDraft(stale);
    await draftAges(stale, 25 * HOUR);
    await runAlarmHandler(stale);
    await runAlarmHandler(stale);
    expect(await tablesOf(stale)).toEqual([]);

    const fresh = newIdentity("member");
    await startDraft(fresh);
    await runAlarmHandler(fresh);
    await runAlarmHandler(fresh);
    expect((await userStateOf(fresh).getDraft()).lines).toHaveLength(1);
  });

  it("leaves a draft alone while it is being submitted, and looks again once the lock opens", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    await draftAges(me, 25 * HOUR);
    expect((await userStateOf(me).beginSubmit()).ok).toBe(true);
    const submitStarted = Date.now();

    await runAlarmHandler(me);
    expect((await userStateOf(me).getDraft()).lines).toHaveLength(1);
    expect(await alarmOf(me)).toBeGreaterThanOrEqual(submitStarted + SUBMIT_LOCK_MS - 1000);
  });

  it("forgets rate-limit calls once they leave the window, then deletes the object's storage", async () => {
    const me = newIdentity("member");
    const before = Date.now();
    await userStateOf(me).takeWriteSlot();
    // With no draft, the alarm is set for when this call leaves the window.
    expect(await alarmOf(me)).toBeGreaterThanOrEqual(before + WRITE_WINDOW_MS);

    await runInDurableObject(userStateOf(me), (_instance, state) => {
      state.storage.sql.exec("UPDATE write_calls SET at = at - ?", WRITE_WINDOW_MS);
    });
    expect(await runDurableObjectAlarm(userStateOf(me))).toBe(true);
    expect(await tablesOf(me)).toEqual([]);
  });

  it("removes the alarm when the draft is cleared and nothing else is left", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    expect(await alarmOf(me)).not.toBeNull();
    expect((await userStateOf(me).clearDraft()).ok).toBe(true);
    expect(await alarmOf(me)).toBeNull();
  });
});

describe("a UserState object with no requests arriving", () => {
  it("is taken out of memory, keeps its draft and its alarm in storage, and picks up where it was", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    const alarm = await alarmOf(me);

    // Cloudflare evicts an idle object; its memory is gone, its storage isn't.
    await evictDurableObject(userStateOf(me));
    expect((await userStateOf(me).getDraft()).lines).toEqual([{ product_id: 7, quantity: 3 }]);
    expect(await alarmOf(me)).toBe(alarm);
  });

  it("is woken by its alarm alone, and the tools then see the cleared draft", async () => {
    const me = newIdentity("member");
    await startDraft(me);
    await draftAges(me, 25 * HOUR);
    await evictDurableObject(userStateOf(me));

    // No tool call in between: only the alarm runs.
    expect(await runDurableObjectAlarm(userStateOf(me))).toBe(true);
    const view = await callTool(me, "view_draft");
    expect(view.isError, JSON.stringify(view.content)).toBeFalsy();
    expect(view.structuredContent).toMatchObject({ customer_id: null, lines: [] });
  });
});
