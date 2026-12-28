import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { userStateOf } from "../src/user-state";
import { newIdentity } from "./helpers";

// The per-user Durable Object (src/user-state.ts): who gets which object.
// The object's name is the whole access check (only the right user can reach
// a name built from their verified company and user), so these tests pin it.

// Every source file's text (the Workers runtime has no file system), for the
// last check in this file. A new file in src/ is included automatically.
const SOURCES = import.meta.glob("../src/*.ts", { query: "?raw", import: "default", eager: true });

// Puts a marker in an object's own storage, straight in its SQLite database.
async function mark(stub: DurableObjectStub, customerId: number): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec("INSERT INTO draft (id, customer_id, updated_at) VALUES (1, ?, ?)", customerId, Date.now());
  });
}

// Reads the marker back, or null if this object has none.
async function markOf(stub: DurableObjectStub): Promise<number | null> {
  return runInDurableObject(stub, (_instance, state) => {
    const rows = state.storage.sql.exec<{ customer_id: number }>("SELECT customer_id FROM draft WHERE id = 1").toArray();
    return rows[0]?.customer_id ?? null;
  });
}

describe("UserState: one object per user per company", () => {
  it("names the object from the company and the user, in that order", () => {
    const me = newIdentity("member");
    expect(tenantObjectName(me)).toBe(`org:${me.orgId}:user:${me.userId}`);
    expect(userStateOf(me).id.equals(exports.UserState.idFromName(`org:${me.orgId}:user:${me.userId}`))).toBe(true);
  });

  it("never lets the same user ID in two companies share an object", async () => {
    // One user ID, as two different companies would see it (two people who
    // happen to have the same ID, or one person in two companies).
    const inA = newIdentity("admin");
    const inB = { ...newIdentity("admin"), userId: inA.userId };
    expect(inB.orgId).not.toBe(inA.orgId);

    const a = userStateOf(inA);
    const b = userStateOf(inB);
    expect(a.id.equals(b.id)).toBe(false);

    // Their storage is separate too: what one writes, the other never sees.
    await mark(a, 101);
    expect(await markOf(b)).toBeNull();
    await mark(b, 202);
    expect(await markOf(a)).toBe(101);
    expect(await markOf(b)).toBe(202);

    // Two objects really are running, one for each company: each one, asked
    // from the inside, gives its own ID. (listDurableObjectIds would list them,
    // but it only knows classes with a binding in env, and UserState is reached
    // through exports.)
    const idInside = (stub: DurableObjectStub) => runInDurableObject(stub, (_instance, state) => state.id.toString());
    expect(await idInside(a)).toBe(a.id.toString());
    expect(await idInside(b)).toBe(b.id.toString());
  });

  it("gives two users in one company two objects, and one user the same object every time", async () => {
    const sara = newIdentity("member");
    const ali = { ...newIdentity("member"), orgId: sara.orgId };
    expect(userStateOf(sara).id.equals(userStateOf(ali).id)).toBe(false);

    // A later request (a fresh context with a new requestId, as on another
    // copy of the Worker) reaches the very same object and its data.
    await mark(userStateOf(sara), 7);
    const later = { ...sara, requestId: `test-${crypto.randomUUID()}` };
    expect(await markOf(userStateOf(later))).toBe(7);
  });

  it("refuses a name part that could make two names look the same", () => {
    // "a:b" + "c" and "a" + "b:c" must not both become "org:a:b:user:c".
    expect(() => userStateOf({ orgId: "a:b", userId: "c" })).toThrow(/orgId/);
    expect(() => userStateOf({ orgId: "a", userId: "b:user:c" })).toThrow(/userId/);
  });

  it("makes its tables in each new object before the first call", async () => {
    const tables = await runInDurableObject(userStateOf(newIdentity("member")), (_instance, state) =>
      state.storage.sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY name")
        .toArray()
        .map((t) => t.name),
    );
    expect(tables).toEqual(["draft", "draft_lines", "read_calls", "used_confirmations", "write_calls"]);
  });
});

describe("only src/user-state.ts and src/company-events.ts open a Durable Object", () => {
  // If a tool used the binding itself, it could build a name from its input
  // (say, a user_id argument) and open someone else's draft. So the binding
  // and the ways to turn a name into an object appear in one file per class
  // only, and that file builds the name with tenantObjectName: per user for
  // UserState (step 11), per company for CompanyEvents (step 15).
  const OPENS_AN_OBJECT = /exports\.(UserState|CompanyEvents)|getByName|idFromName|newUniqueId|idFromString/;
  const OPENERS = ["../src/user-state.ts", "../src/company-events.ts"];

  it("reads every source file", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(20);
    expect(SOURCES["../src/user-state.ts"]).toMatch(/exports\.UserState\.getByName\(tenantObjectName\(ctx\)\)/);
    expect(SOURCES["../src/company-events.ts"]).toMatch(/exports\.CompanyEvents\.getByName\(tenantObjectName\(ctx, "company"\)\)/);
  });

  it.each(Object.entries(SOURCES).filter(([file]) => !OPENERS.includes(file)))(
    "%s never opens a Durable Object itself",
    (file, source) => {
      const lines = source.split("\n");
      const hit = lines.findIndex((line) => OPENS_AN_OBJECT.test(line));
      expect(hit, `${file}:${hit + 1}: ${lines[hit]?.trim()}`).toBe(-1);
    },
  );
});
