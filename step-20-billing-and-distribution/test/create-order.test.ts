import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { callTool, connectAs, newIdentity, textOf, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// create_order, called through the MCP server the way Claude or ChatGPT would,
// on this run's own Neon branch. The owner's connection checks what was saved.
//
//   A  a copy of the demo company (orders SO-1001 to SO-1060)
//   B  one customer and one product of its own, numbered 77, which A doesn't
//      have, to show "not found" reads the same for another company's row

const companyA = newIdentity("member");
const companyB = newIdentity("member");

type Order = {
  order_no: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: string; line_total: string }[];
  units: number;
  order_total: string;
};
const orderOf = (r: ToolResult) => r.structuredContent as Order;
const today = () => new Date().toISOString().slice(0, 10);

const owner = <T>(sql: string, params: unknown[] = []): Promise<T[]> =>
  withOwner(async (db) => (await db.query(sql, params)).rows as T[]);
const orderCount = async (orgId: string) =>
  (await owner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId]))[0]!.n;
const idOf = async (table: "customers" | "products", name: string) => {
  const column = table === "customers" ? "customer_id" : "product_id";
  const [row] = await owner<{ id: string }>(`SELECT ${column} AS id FROM ${table} WHERE org_id = $1 AND name = $2`, [companyA.orgId, name]);
  return Number(row!.id);
};

let quetta: number; // Quetta Grocers
let sugar: number; // Sugar 1kg
let oil: number; // Cooking oil 5L, list price 2,950

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, companyA.orgId);
    const b = companyB.orgId;
    await db.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 77, 'Stationery')`, [b]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 77, 77, 'Notebook A5', 150)`, [b]);
    await db.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 77, 'Gilgit Books', 'orders@gilgitbooks.example', 'Gilgit')`,
      [b],
    );
    await db.query("COMMIT");
  });
  quetta = await idOf("customers", "Quetta Grocers");
  sugar = await idOf("products", "Sugar 1kg");
  oil = await idOf("products", "Cooking oil 5L");
});

describe("create_order's contract", () => {
  it("is marked as a write that adds, and is not safe to repeat", async () => {
    const { tools } = await (await connectAs(companyA)).listTools();
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    const inputs = Object.keys(tool?.inputSchema.properties ?? {});
    expect(inputs.sort()).toEqual(["customer_id", "lines", "order_date"]); // no price, no company
  });
});

describe("create_order", () => {
  it("saves the order and its lines, copying each product's current list price", async () => {
    const result = await callTool(companyA, "create_order", {
      customer_id: quetta,
      lines: [
        { product_id: oil, quantity: 2 },
        { product_id: sugar, quantity: 10 },
      ],
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const order = orderOf(result);
    expect(order).toMatchObject({ order_no: "SO-1061", order_date: today(), customer: "Quetta Grocers", units: 12 });

    // What the database holds: the prices are the products' list prices.
    const saved = await owner<{ product: string; quantity: number; unit_price: string; list_price: string }>(
      `SELECT p.name AS product, i.quantity, i.unit_price::text, p.list_price::text
         FROM orders o
         JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         JOIN products p    ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE o.org_id = $1 AND o.order_no = 'SO-1061'
        ORDER BY p.name`,
      [companyA.orgId],
    );
    expect(saved).toHaveLength(2);
    expect(saved.every((line) => line.unit_price === line.list_price)).toBe(true);
    const total = saved.reduce((sum, line) => sum + line.quantity * Number(line.unit_price), 0);
    expect(order.order_total).toBe(total.toFixed(2));

    // It is now the newest order.
    const newest = (await callTool(companyA, "list_orders", { page_size: 1 })).structuredContent as { orders: { order_no: string }[] };
    expect(newest.orders[0]?.order_no).toBe("SO-1061");
  });

  it("keeps an order's price when the list price changes later", async () => {
    const first = orderOf(await callTool(companyA, "create_order", { customer_id: quetta, lines: [{ product_id: oil, quantity: 1 }] }));
    expect(first.lines[0]?.unit_price).toBe("2950.00");

    await owner("UPDATE products SET list_price = 3100 WHERE org_id = $1 AND product_id = $2", [companyA.orgId, oil]);
    try {
      const [kept] = await owner<{ unit_price: string }>(
        `SELECT i.unit_price::text FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
          WHERE o.org_id = $1 AND o.order_no = $2`,
        [companyA.orgId, first.order_no],
      );
      expect(kept?.unit_price).toBe("2950.00"); // the sale keeps its own price

      const second = orderOf(await callTool(companyA, "create_order", { customer_id: quetta, lines: [{ product_id: oil, quantity: 1 }] }));
      expect(second.lines[0]?.unit_price).toBe("3100.00"); // a new sale gets today's price
    } finally {
      await owner("UPDATE products SET list_price = 2950 WHERE org_id = $1 AND product_id = $2", [companyA.orgId, oil]);
    }
  });

  it("refuses bad input with a message that says how to fix it, and saves nothing", async () => {
    const before = await orderCount(companyA.orgId);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const cases: [Record<string, unknown>, string | null][] = [
      [{ customer_id: quetta, lines: [] }, null],
      [{ customer_id: quetta, lines: [{ product_id: sugar, quantity: 0 }] }, null],
      [{ customer_id: quetta, lines: [{ product_id: sugar, quantity: 10_001 }] }, null],
      [{ customer_id: quetta, lines: [{ product_id: sugar, quantity: 1, unit_price: 1 }] }, null],
      [{ customer_id: -1, lines: [{ product_id: sugar, quantity: 1 }] }, null],
      [{ customer_id: quetta, order_date: "2026-02-30", lines: [{ product_id: sugar, quantity: 1 }] }, null],
      [{ customer_id: quetta, order_date: tomorrow, lines: [{ product_id: sugar, quantity: 1 }] }, "in the future"],
      [{ customer_id: quetta, order_date: "2020-01-01", lines: [{ product_id: sugar, quantity: 1 }] }, "days ago"],
      [
        { customer_id: quetta, lines: [{ product_id: sugar, quantity: 1 }, { product_id: sugar, quantity: 2 }] },
        "appears on more than one line",
      ],
    ];
    for (const [args, message] of cases) {
      const result = await callTool(companyA, "create_order", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      if (message) expect(textOf(result)).toContain(message);
    }
    expect(await orderCount(companyA.orgId)).toBe(before);
  });

  it("refuses the whole order if one product isn't found, leaving nothing behind", async () => {
    const before = await orderCount(companyA.orgId);
    const result = await callTool(companyA, "create_order", {
      customer_id: quetta,
      lines: [
        { product_id: sugar, quantity: 1 },
        { product_id: 999_999, quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Product 999999 not found in your company");
    expect(await orderCount(companyA.orgId)).toBe(before);
  });

  it("says 'not found' in the same words for another company's row as for no row at all", async () => {
    // 77 exists, but in company B; 78 exists nowhere.
    const text = async (args: Record<string, unknown>) => textOf(await callTool(companyA, "create_order", args)).replace(/\d+/g, "#");
    expect(await text({ customer_id: 77, lines: [{ product_id: sugar, quantity: 1 }] })).toBe(
      await text({ customer_id: 78, lines: [{ product_id: sugar, quantity: 1 }] }),
    );
    expect(await text({ customer_id: quetta, lines: [{ product_id: 77, quantity: 1 }] })).toBe(
      await text({ customer_id: quetta, lines: [{ product_id: 78, quantity: 1 }] }),
    );
  });

  it("gives two orders placed at the same moment different numbers", async () => {
    const place = () => callTool(companyA, "create_order", { customer_id: quetta, lines: [{ product_id: sugar, quantity: 1 }] });
    const [one, two] = await Promise.all([place(), place()]);
    expect(one?.isError, textOf(one!)).toBeFalsy();
    expect(two?.isError, textOf(two!)).toBeFalsy();
    const numbers = [orderOf(one!).order_no, orderOf(two!).order_no].map((n) => Number(n.slice(3))).sort();
    expect(numbers[1]! - numbers[0]!).toBe(1);
  });

  it("creates orders only in the caller's company", async () => {
    const result = await callTool(companyB, "create_order", { customer_id: 77, lines: [{ product_id: 77, quantity: 3 }] });
    expect(orderOf(result)).toMatchObject({ order_no: "SO-1001", customer: "Gilgit Books", order_total: "450.00" });
    const [row] = await owner<{ org_id: string }>("SELECT org_id FROM orders WHERE org_id = $1", [companyB.orgId]);
    expect(row?.org_id).toBe(companyB.orgId);
    const a = await callTool(companyA, "list_orders", { page_size: 50 });
    expect(JSON.stringify(a)).not.toContain("Gilgit");
  });
});
