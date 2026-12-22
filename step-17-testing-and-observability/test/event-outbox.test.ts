import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrder } from "../src/create-order";
import { forTenant } from "../src/db";
import { OrderCreatedData, ThresholdReachedData } from "../src/events";
import { beginImport, saveRows } from "../src/order-imports";
import { envelopeOf } from "../src/tenant";
import { seedTwoCompanies } from "./fixtures";
import { callTool, newIdentity, type Identity } from "./helpers";
import { withOwner } from "./owner-db";

// The event outbox (step 15, src/event-outbox.ts): every new order writes
// order.created, and the order that takes a month over the company's target
// writes sales.threshold_reached, in the SAME transaction as the order. Then,
// after the commit, the tool tells the events queue. The queue's send is
// replaced here so nothing is delivered in the background; delivery has its
// own tests (test/event-delivery.test.ts).
//
//   A  the demo company (fixtures): PKR, a monthly target in its playbook
//   B  the "Zebra" company, which has one event of its own (seq 1)

const A = newIdentity("member");
const B = newIdentity("member");

type OutboxRow = {
  seq: number;
  name: string;
  data: Record<string, unknown>;
  user_id: string;
  request_id: string;
  month: string | null;
  threshold: string | null;
};
const owner = <T>(sql: string, params: unknown[] = []): Promise<T[]> => withOwner(async (db) => (await db.query(sql, params)).rows as T[]);
const outbox = (orgId: string) =>
  owner<OutboxRow>(
    "SELECT seq::int AS seq, name, data, user_id, request_id, month::text AS month, threshold::text AS threshold FROM event_outbox WHERE org_id = $1 ORDER BY seq",
    [orgId],
  );
const today = () => new Date().toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);

// This month's sales for A, as text with two decimals.
const monthTotal = async () =>
  (
    await owner<{ total: string }>(
      `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::text AS total
         FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = $1 AND date_trunc('month', o.order_date) = date_trunc('month', current_date)`,
      [A.orgId],
    )
  )[0]!.total;
const setTarget = (target: string | null) =>
  owner("UPDATE company_playbook SET monthly_target = $2 WHERE org_id = $1", [A.orgId, target]);
const plus = (amount: string, extra: number) => (Number(amount) + extra).toFixed(2);

let customer: number; // Quetta Grocers
let oil: number; // Cooking oil 5L, list price 2,950
let sent: ReturnType<typeof vi.spyOn>;

const orderOil = (who: Identity = A, quantity = 1) => callTool(who, "create_order", { customer_id: customer, lines: [{ product_id: oil, quantity }] });

beforeAll(async () => {
  await seedTwoCompanies(A.orgId, B.orgId);
  const [c] = await owner<{ id: string }>("SELECT customer_id AS id FROM customers WHERE org_id = $1 AND name = 'Quetta Grocers'", [A.orgId]);
  const [p] = await owner<{ id: string }>("SELECT product_id AS id FROM products WHERE org_id = $1 AND name = 'Cooking oil 5L'", [A.orgId]);
  customer = Number(c!.id);
  oil = Number(p!.id);
});

beforeEach(async () => {
  sent = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
  // No threshold unless a test sets one.
  await setTarget(null);
});
afterEach(() => vi.restoreAllMocks());

describe("order.created", () => {
  it("is written with the order, in the outbox, with the tenant envelope and the next seq", async () => {
    const before = await outbox(A.orgId);
    const result = await orderOil();
    expect(result.isError).toBeFalsy();
    const order = result.structuredContent as { order_no: string; order_date: string; units: number; order_total: string };

    const added = (await outbox(A.orgId)).slice(before.length);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ seq: before.at(-1)!.seq + 1, name: "order.created", user_id: A.userId, request_id: A.requestId, month: null });
    // The payload: what the schema allows, and exactly the saved order.
    expect(OrderCreatedData.parse(added[0]!.data)).toEqual({
      order_no: order.order_no,
      order_date: order.order_date,
      customer_id: customer,
      customer: "Quetta Grocers",
      units: 1,
      order_total: order.order_total,
      currency: "PKR",
    });
    // After the commit, the queue hears about it: the envelope, nothing else.
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]![0]).toEqual({ tenant: envelopeOf(A) });
  });

  it("is not written, and nothing is sent, when the order is refused", async () => {
    const before = await outbox(A.orgId);
    const refused = await callTool(A, "create_order", { customer_id: customer, lines: [{ product_id: 999_999, quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(await outbox(A.orgId)).toEqual(before);
    expect(sent).not.toHaveBeenCalled();
  });

  it("disappears with the order when the transaction rolls back after it", async () => {
    const before = await outbox(A.orgId);
    await expect(
      forTenant(
        A,
        async (db) => {
          await createOrder(db, A.orgId, { customer_id: customer, order_date: today(), lines: [{ product_id: oil, quantity: 1 }] }, A);
          throw new Error("connection lost after the order");
        },
        { write: true },
      ),
    ).rejects.toThrow("connection lost");
    expect(await outbox(A.orgId)).toEqual(before);
  });

  it("gets a different seq for each of two orders made at the same moment", async () => {
    const before = await outbox(A.orgId);
    const results = await Promise.all([orderOil(), orderOil()]);
    expect(results.every((r) => !r.isError)).toBe(true);
    const seqs = (await outbox(A.orgId)).slice(before.length).map((e) => e.seq);
    expect(seqs).toEqual([before.at(-1)!.seq + 1, before.at(-1)!.seq + 2]);
  });

  it("is counted per company: B's stream is its own, whatever A does", async () => {
    // B has one event of its own; A's many orders don't move B's seq.
    expect((await outbox(B.orgId)).map((e) => e.seq)).toEqual([1]);
    const a = await outbox(A.orgId);
    expect(a.length).toBeGreaterThan(1);
    expect(a.every((e) => !JSON.stringify(e.data).includes("Zebra"))).toBe(true);
  });

  it("is written for each order a bulk import saves, in the import's own transaction", async () => {
    const before = await outbox(A.orgId);
    const rows = [2, 3].map((row) => ({ row, cells: [today(), "ali@quettagrocers.example", "Mango juice 1L", "2", "250.00"] }));
    const sha = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const saved = await forTenant(
      A,
      async (db) => {
        const begun = await beginImport(db, A.orgId, A.userId, sha, rows.length);
        if (!("importId" in begun)) throw new Error("not started");
        return saveRows(db, A.orgId, A.userId, begun.importId, rows, "import-request");
      },
      { write: true },
    );
    expect(saved).toMatchObject({ saved: 2 });
    const added = (await outbox(A.orgId)).slice(before.length);
    expect(added.map((e) => [e.name, e.request_id, e.data.order_total, e.data.units])).toEqual([
      ["order.created", "import-request", "500.00", 2],
      ["order.created", "import-request", "500.00", 2],
    ]);
  });
});

describe("sales.threshold_reached", () => {
  it("fires once, from the order that takes the month over the target", async () => {
    const target = plus(await monthTotal(), 100);
    await setTarget(target);
    const before = await outbox(A.orgId);

    const crossing = await orderOil();
    const added = (await outbox(A.orgId)).slice(before.length);
    expect(added.map((e) => e.name)).toEqual(["order.created", "sales.threshold_reached"]);
    expect(added[1]).toMatchObject({ month: `${thisMonth()}-01`, threshold: target, user_id: A.userId });
    expect(ThresholdReachedData.parse(added[1]!.data)).toEqual({
      month: thisMonth(),
      total: await monthTotal(),
      threshold: target,
      currency: "PKR",
      order_no: (crossing.structuredContent as { order_no: string }).order_no,
    });

    // The month is already over the target: the next order is just an order.
    const again = await outbox(A.orgId);
    await orderOil();
    expect((await outbox(A.orgId)).slice(again.length).map((e) => e.name)).toEqual(["order.created"]);
  });

  it("fires again when an admin raises the target and the month crosses the new one", async () => {
    const target = plus(await monthTotal(), 50);
    await setTarget(target);
    const before = await outbox(A.orgId);
    await orderOil();
    const added = (await outbox(A.orgId)).slice(before.length);
    expect(added.map((e) => [e.name, e.threshold])).toEqual([
      ["order.created", null],
      ["sales.threshold_reached", target],
    ]);
  });

  it("names the right order when one import crosses the target halfway", async () => {
    // Each row is 500.00. Over the target after the second row, not the first.
    await setTarget(plus(await monthTotal(), 600));
    const before = await outbox(A.orgId);
    const rows = [2, 3, 4].map((row) => ({ row, cells: [today(), "ali@quettagrocers.example", "Mango juice 1L", "2", "250.00"] }));
    const sha = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await forTenant(
      A,
      async (db) => {
        const begun = await beginImport(db, A.orgId, A.userId, sha, rows.length);
        if (!("importId" in begun)) throw new Error("not started");
        return saveRows(db, A.orgId, A.userId, begun.importId, rows, "import-request");
      },
      { write: true },
    );
    const added = (await outbox(A.orgId)).slice(before.length);
    expect(added.map((e) => e.name)).toEqual(["order.created", "order.created", "order.created", "sales.threshold_reached"]);
    expect(added[3]!.data.order_no).toBe(added[1]!.data.order_no);
  });

  it("never fires for a company with no target", async () => {
    await setTarget(null);
    const before = await outbox(A.orgId);
    await orderOil(A, 50);
    expect((await outbox(A.orgId)).slice(before.length).map((e) => e.name)).toEqual(["order.created"]);
  });
});
