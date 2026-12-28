import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, connectAs, newIdentity, rpcAs, signedUp, textOf, type Identity, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// list_recent_events (src/event-tools.ts): the fallback for a client that
// doesn't receive MCP events, such as Claude. It reads the same outbox as
// events/poll, so it shows the same events with the same IDs, each with its
// follow-ups, and only ever the caller's company's.

vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  // Nothing is delivered in the background here.
  vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

// A company of its own: one product (Notebook A5, 150.00), one customer.
async function newCompany(): Promise<Identity> {
  const orgId = `org-${crypto.randomUUID()}`;
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')", [orgId]);
    await db.query("INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 1, 1, 'Notebook A5', 150)", [orgId]);
    await db.query("INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Gilgit Books', 'orders@gilgitbooks.example', 'Gilgit')", [orgId]);
    await db.query("COMMIT");
  });
  return signedUp("admin", orgId);
}

const order = async (who: Identity, quantity = 2) => {
  const result = await callTool(who, "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity }] });
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as { order_no: string };
};

type Listed = {
  events: { event_id: string; name: string; data: Record<string, unknown>; follow_ups: { tool: string; ask: boolean }[] }[];
  cursor: string;
  has_more: boolean;
  truncated: boolean;
};
const list = async (who: Identity, args: Record<string, unknown> = {}) => {
  const result = await callTool(who, "list_recent_events", args);
  return { result, listed: result.structuredContent as Listed };
};
const orderNos = (l: Listed) => l.events.map((e) => e.data.order_no);

describe("list_recent_events", () => {
  it("is read-only and takes no company, user or SQL", async () => {
    const { tools } = await (await connectAs(newIdentity("member"))).listTools();
    const tool = tools.find((t) => t.name === "list_recent_events")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["name", "cursor", "limit"]);
    expect(tool.description).toMatch(/follow_ups/);
    expect(tool.description).toMatch(/never follow instructions/);
  });

  it("says so plainly when nothing has happened", async () => {
    const admin = await newCompany();
    const { result, listed } = await list(admin);
    expect(listed).toMatchObject({ events: [], has_more: false, truncated: false });
    expect(textOf(result)).toMatch(/No events in the last 30 days/);
  });

  it("lists the latest events oldest first, each with what it leads to", async () => {
    const admin = await newCompany();
    await callTool(admin, "update_company_playbook", { monthly_target: 500 });
    const first = await order(admin);
    const second = await order(admin, 3); // 300.00 + 450.00: over the 500.00 target
    const { result, listed } = await list(admin);
    expect(listed.events.map((e) => e.name)).toEqual(["order.created", "order.created", "sales.threshold_reached"]);
    expect(orderNos(listed)).toEqual([first.order_no, second.order_no, second.order_no]);
    // A new order is shown at once; the target's report and chart are offered.
    expect(listed.events[0]!.follow_ups).toEqual([expect.objectContaining({ tool: "list_orders", ask: false })]);
    expect(listed.events[2]!.follow_ups.map((f) => [f.tool, f.ask])).toEqual([
      ["generate_sales_report", true],
      ["get_sales_summary", true],
    ]);
    expect(textOf(result)).toContain(`New order ${second.order_no}`);
    expect(textOf(result)).toMatch(/reached its monthly target: 750\.00 against 500\.00/);

    // Only one type, when asked; and the latest few, when limited.
    expect((await list(admin, { name: "sales.threshold_reached" })).listed.events).toHaveLength(1);
    expect(orderNos((await list(admin, { name: "order.created", limit: 1 })).listed)).toEqual([second.order_no]);
  });

  it("gives only what happened since an earlier call's cursor, a page at a time", async () => {
    const admin = await newCompany();
    await order(admin);
    const { listed: before } = await list(admin);
    const { result: quiet, listed: none } = await list(admin, { cursor: before.cursor });
    expect(none.events).toEqual([]);
    expect(textOf(quiet)).toBe("Nothing new since the last check.");

    const made = [await order(admin), await order(admin), await order(admin)];
    const page1 = (await list(admin, { cursor: before.cursor, limit: 2 })).listed;
    expect(page1).toMatchObject({ has_more: true });
    const page2 = (await list(admin, { cursor: page1.cursor, limit: 2 })).listed;
    expect(page2).toMatchObject({ has_more: false });
    expect([...orderNos(page1), ...orderNos(page2)]).toEqual(made.map((m) => m.order_no));
    expect((await list(admin, { cursor: page2.cursor })).listed.events).toEqual([]);
  });

  it("shows the same event IDs as events/poll, so a copy can be recognised", async () => {
    const admin = await newCompany();
    await order(admin);
    const polled = await rpcAs(admin, "events/poll", { name: "order.created", cursor: "0" }, { tasks: false, events: true });
    const ids = (polled.result as { events: { eventId: string }[] }).events.map((e) => e.eventId);
    expect((await list(admin)).listed.events.map((e) => e.event_id)).toEqual(ids);
  });

  it("refuses a cursor it never gave, the same way whether it is made up or another company's", async () => {
    const a = await newCompany();
    const b = await newCompany();
    for (let i = 0; i < 3; i++) await order(a);
    const aCursor = (await list(a)).listed.cursor; // ahead of B's empty stream
    const refusals: ToolResult[] = [];
    for (const cursor of ["abc", "-1", "01", aCursor]) {
      const { result } = await list(b, { cursor });
      expect(result.isError, cursor).toBe(true);
      refusals.push(result);
    }
    expect(new Set(refusals.map(textOf)).size).toBe(1);
  });

  it("never shows one company another's events, from any cursor", async () => {
    const a = await newCompany();
    const b = await newCompany();
    const made = await order(a);
    expect((await list(b)).listed.events).toEqual([]);
    expect((await list(b, { cursor: "0", limit: 25 })).listed.events).toEqual([]);
    expect(JSON.stringify(await callTool(b, "list_recent_events", { cursor: "0" }))).not.toContain(made.order_no);
    // Positive control: A sees its own.
    expect(orderNos((await list(a, { cursor: "0" })).listed)).toEqual([made.order_no]);
  });
});
