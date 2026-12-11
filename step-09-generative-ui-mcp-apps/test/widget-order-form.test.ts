import { RESOURCE_URI_META_KEY } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { WIDGETS } from "../src/widgets";
import {
  createdOrderNote,
  earliestDate,
  estimateTotal,
  initialDraft,
  orderArguments,
  readCreatedOrder,
  readOrderForm,
  type Draft,
  type OrderFormData,
} from "../widgets/shared/order-form";
import { callTool, connectAs, newIdentity, textOf } from "./helpers";
import { withOwner } from "./owner-db";

// The OrderForm widget and open_order_form. The form reads only; the order is
// created when the person presses Create order and the widget calls
// create_order through the host. These tests take that same path: the
// widget's helpers (widgets/shared/order-form.ts) build the call, and the
// test sends it as the host would, as the signed-in user.

const member = newIdentity("member"); // a copy of the demo company: any member may enter orders
const LONG = 60_000;

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, member.orgId);
    await db.query("COMMIT");
  });
});

// A small form, for the pure checks.
const form: OrderFormData = {
  customers: [{ customer_id: 1, name: "Quetta Grocers", city: "Quetta" }],
  products: [
    { product_id: 1, name: "Basmati rice 5kg", category: "Grocery", list_price: "2400.00" },
    { product_id: 2, name: "Mango juice 1L", category: "Beverages", list_price: "350.00" },
  ],
  truncated: false,
  today: "2026-12-10",
  prefill: { customer_id: null, lines: [] },
  limits: { max_lines: 20, max_quantity: 10_000, max_backdate_days: 365 },
};
const draft = (change: Partial<Draft> = {}): Draft => ({
  customer_id: "1",
  order_date: "2026-12-10",
  lines: [{ product_id: "1", quantity: "2" }],
  ...change,
});
const problem = (d: Draft) => {
  const checked = orderArguments(d, form);
  return checked.ok ? null : checked.problem;
};

describe("the form's own checks", () => {
  it("builds create_order's arguments from a complete form", () => {
    expect(orderArguments(draft({ lines: [{ product_id: "1", quantity: "2" }, { product_id: "2", quantity: "12" }] }), form)).toEqual({
      ok: true,
      args: { customer_id: 1, order_date: "2026-12-10", lines: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 12 }] },
    });
  });

  it("says what is missing or wrong, one thing at a time", () => {
    expect(problem(draft({ customer_id: "" }))).toBe("Choose the customer.");
    expect(problem(draft({ order_date: "2026-12-11" }))).toBe("The order date can't be in the future.");
    expect(problem(draft({ order_date: "2025-12-09" }))).toBe("The order date can be at most 365 days ago.");
    expect(problem(draft({ lines: [] }))).toBe("Add at least one line.");
    expect(problem(draft({ lines: [{ product_id: "", quantity: "1" }] }))).toBe("Choose the product on line 1.");
    expect(problem(draft({ lines: [{ product_id: "1", quantity: "1.5" }] }))).toMatch(/^The quantity on line 1 must be a whole number/);
    expect(problem(draft({ lines: [{ product_id: "1", quantity: "0" }] }))).toMatch(/^The quantity on line 1/);
    expect(problem(draft({ lines: [{ product_id: "1", quantity: "1" }, { product_id: "1", quantity: "3" }] }))).toBe(
      "Basmati rice 5kg is on more than one line. Put it on one line with the total quantity.",
    );
    // A product the form doesn't list (say, another company's ID) is never sent.
    expect(problem(draft({ lines: [{ product_id: "77", quantity: "1" }] }))).toBe("Choose the product on line 1.");
  });

  it("estimates the total at list prices, ignoring unfinished lines", () => {
    expect(estimateTotal(draft({ lines: [{ product_id: "1", quantity: "2" }, { product_id: "2", quantity: "3" }, { product_id: "", quantity: "9" }] }), form)).toBe(
      5850,
    );
    expect(earliestDate(form)).toBe("2025-12-10");
  });

  it("starts from what the model filled in, or one empty line", () => {
    expect(initialDraft(form)).toEqual({ customer_id: "", order_date: "2026-12-10", lines: [{ product_id: "", quantity: "1" }] });
    const filled = { ...form, prefill: { customer_id: 1, lines: [{ product_id: 2, quantity: 6 }] } };
    expect(initialDraft(filled)).toEqual({ customer_id: "1", order_date: "2026-12-10", lines: [{ product_id: "2", quantity: "6" }] });
  });
});

describe("open_order_form shows the OrderForm widget", () => {
  it("points the host at the OrderForm screen, and is read-only", async () => {
    const { tools } = await (await connectAs(member)).listTools();
    const tool = tools.find((t) => t.name === "open_order_form");
    const meta = tool?._meta as Record<string, unknown> & { ui?: { resourceUri?: string } };
    expect(meta?.ui?.resourceUri).toBe(WIDGETS.orderForm.uri);
    expect(meta?.[RESOURCE_URI_META_KEY]).toBe(WIDGETS.orderForm.uri);
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("gives a member the company's customers and products, and creates nothing", async () => {
    const ordersBefore = await withOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [member.orgId])).rows[0].n);
    const result = await callTool(member, "open_order_form");
    expect(result.isError, textOf(result)).toBeFalsy();
    const data = readOrderForm(result.structuredContent)!;
    expect(data.customers).toHaveLength(8);
    expect(data.products).toHaveLength(11);
    expect(data.truncated).toBe(false);
    expect(data.today).toBe(new Date().toISOString().slice(0, 10));
    expect(textOf(result)).toMatch(/^Opened the order form with 8 customer\(s\) and 11 product\(s\)\./);
    const ordersAfter = await withOwner(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [member.orgId])).rows[0].n);
    expect(ordersAfter).toBe(ordersBefore);
  });

  it("fills in what the model passes, keeping only the company's own customers and products", async () => {
    const result = await callTool(member, "open_order_form", { customer_id: 2, lines: [{ product_id: 3, quantity: 5 }, { product_id: 999, quantity: 1 }] });
    expect(result.structuredContent?.prefill).toEqual({ customer_id: 2, lines: [{ product_id: 3, quantity: 5 }] });
    const unknown = await callTool(member, "open_order_form", { customer_id: 999 });
    expect(unknown.structuredContent?.prefill).toEqual({ customer_id: null, lines: [] });
  });

  it("refuses a company or any argument it doesn't define", async () => {
    const result = await callTool(member, "open_order_form", { org_id: "another-company" });
    expect(result.isError).toBe(true);
  });
});

describe("Create order, pressed in the widget", () => {
  it(
    "creates the order through create_order, at the prices the form estimated, and tells the model",
    async () => {
      const opened = await callTool(member, "open_order_form");
      const data = readOrderForm(opened.structuredContent)!;
      // The person picks the first customer and two products.
      const entered: Draft = {
        ...initialDraft(data),
        customer_id: String(data.customers[0]!.customer_id),
        lines: [
          { product_id: String(data.products[0]!.product_id), quantity: "3" },
          { product_id: String(data.products[1]!.product_id), quantity: "1" },
        ],
      };
      const checked = orderArguments(entered, data);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;

      // What app.callServerTool sends through the host.
      const created = await callTool(member, "create_order", checked.args);
      expect(created.isError, textOf(created)).toBeFalsy();
      const order = readCreatedOrder(created.structuredContent)!;
      expect(order.order_no).toMatch(/^SO-\d+$/);
      expect(order.customer).toBe(data.customers[0]!.name);
      expect(order.lines.map((l) => l.quantity).sort()).toEqual([1, 3]);
      expect(Number(order.order_total)).toBeCloseTo(estimateTotal(entered, data), 2);

      // The note the widget gives the model names the order, so it isn't created twice.
      expect(createdOrderNote(order)).toMatch(new RegExp(`^The user created order ${order.order_no} in the order form: .* It is saved; don't create it again\\.$`));
    },
    LONG,
  );

  it("shows the server's own message when create_order refuses", async () => {
    // A customer the form would never offer, sent anyway: the server's
    // checks, not the widget's, decide.
    const refused = await callTool(member, "create_order", { customer_id: 999, lines: [{ product_id: 1, quantity: 1 }] });
    expect(refused.isError).toBe(true);
    expect(readCreatedOrder(refused.structuredContent)).toBeNull();
    expect(textOf(refused)).toMatch(/not found in your company/);
  });
});
