import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { callTool, connectAs, newIdentity, textOf, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// list_orders and get_sales_summary, called through the MCP server the way
// Claude or ChatGPT would, on this run's own Neon branch.
//
//   A  a copy of the demo company: 60 orders, 8 customers, 11 products
//   B  one order of its own, SO-1, with the SAME row IDs as A (1), so a query
//      that forgot the company would mix them up and fail these tests

const companyA = newIdentity("member");
const companyB = newIdentity("member");

// For tests that page or call a tool many times: each call opens its own
// connection to Neon.
const LONG = 120_000;

type Order = { order_no: string; order_date: string; customer: string; customer_id: number; city: string };
type Page = { orders: Order[]; next_cursor: string | null; total_matching: number | null };
type Summary = {
  rows: Record<string, string | number | null>[];
  totals: { orders: number; units: number; revenue: string; groups: number };
};

const page = (r: ToolResult) => r.structuredContent as Page;
const summary = (r: ToolResult) => r.structuredContent as Summary;

// Pages through list_orders with these filters and returns every order seen.
async function allOrders(identity: typeof companyA, filters: Record<string, unknown>, pageSize = 7): Promise<{ orders: Order[]; pages: Page[] }> {
  const pages: Page[] = [];
  let cursor: string | undefined;
  do {
    const result = await callTool(identity, "list_orders", { ...filters, page_size: pageSize, ...(cursor ? { cursor } : {}) });
    expect(result.isError, textOf(result)).toBeFalsy();
    pages.push(page(result));
    cursor = page(result).next_cursor ?? undefined;
  } while (cursor && pages.length < 50);
  return { orders: pages.flatMap((p) => p.orders), pages };
}

// Figures the owner reads straight from the tables, to check the tools against.
const ownerValue = <T>(sql: string, params: unknown[]): Promise<T> =>
  withOwner(async (db) => Object.values((await db.query(sql, params)).rows[0] ?? {})[0] as T);

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, companyA.orgId);
    const b = companyB.orgId;
    await db.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')`, [b]);
    await db.query(`INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 1, 1, 'Notebook A5', 150)`, [b]);
    await db.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Gilgit Books', 'orders@gilgitbooks.example', 'Gilgit')`,
      [b],
    );
    await db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-1', 1, '2026-11-02')`, [b]);
    await db.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 4, 150)`, [b]);
    await db.query("COMMIT");
  });
});

describe("the list and summary tools' contract", () => {
  it("are read-only and take no SQL and no company", async () => {
    const { tools } = await (await connectAs(companyA)).listTools();
    for (const name of ["list_orders", "get_sales_summary"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      expect(tool?.annotations?.destructiveHint, name).toBe(false);
      const inputs = Object.keys(tool?.inputSchema.properties ?? {});
      expect(inputs.filter((key) => /sql|query|org|company|user|tenant/i.test(key)), name).toEqual([]);
    }
  });

  it("refuse a page size the context can't afford", async () => {
    const result = await callTool(companyA, "list_orders", { page_size: 500 });
    expect(result.isError).toBe(true);
  });
});

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", { timeout: LONG }, async () => {
    const { orders, pages } = await allOrders(companyA, {});
    const numbers = orders.map((o) => o.order_no);
    expect(numbers).toHaveLength(60);
    expect(new Set(numbers).size).toBe(60); // no order shown twice
    expect(pages).toHaveLength(9); // 8 full pages of 7, then 4
    expect(pages[0]?.total_matching).toBe(60);
    expect(pages.slice(1).every((p) => p.total_matching === null)).toBe(true);
    expect(pages.at(-1)?.next_cursor).toBeNull();
    const dates = orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("filters by customer", { timeout: LONG }, async () => {
    const quetta = await ownerValue<string>("SELECT customer_id FROM customers WHERE org_id = $1 AND name = 'Quetta Grocers'", [companyA.orgId]);
    const expected = await ownerValue<number>("SELECT count(*)::int FROM orders WHERE org_id = $1 AND customer_id = $2", [companyA.orgId, quetta]);
    const { orders } = await allOrders(companyA, { customer_id: Number(quetta) });
    expect(orders).toHaveLength(expected);
    expect(new Set(orders.map((o) => o.customer))).toEqual(new Set(["Quetta Grocers"]));
  });

  it("filters by product: the only Laundry powder order", async () => {
    const laundry = await ownerValue<string>("SELECT product_id FROM products WHERE org_id = $1 AND name = 'Laundry powder 2kg'", [companyA.orgId]);
    const result = await callTool(companyA, "list_orders", { product_id: Number(laundry) });
    expect(page(result).orders.map((o) => o.order_no)).toEqual(["SO-1026"]);
    expect(page(result).next_cursor).toBeNull();
  });

  it("filters by date range", { timeout: LONG }, async () => {
    const range = { from: "2026-03-01", to: "2026-05-31" };
    const expected = await ownerValue<number>(
      "SELECT count(*)::int FROM orders WHERE org_id = $1 AND order_date BETWEEN $2 AND $3",
      [companyA.orgId, range.from, range.to],
    );
    const { orders, pages } = await allOrders(companyA, range, 5);
    expect(orders).toHaveLength(expected);
    expect(pages[0]?.total_matching).toBe(expected);
    expect(orders.every((o) => o.order_date >= range.from && o.order_date <= range.to)).toBe(true);
  });

  it("refuses a cursor it didn't make, or one from other filters, with a way out", async () => {
    const junk = await callTool(companyA, "list_orders", { cursor: "not-a-cursor" });
    expect(junk.isError).toBe(true);
    expect(textOf(junk)).toContain("without a cursor");

    const first = page(await callTool(companyA, "list_orders", { page_size: 5 }));
    const moved = await callTool(companyA, "list_orders", { page_size: 5, from: "2026-01-01", cursor: first.next_cursor });
    expect(moved.isError).toBe(true);
    expect(textOf(moved)).toContain("different filters");
  });

  it("shows each company only its own orders, and refuses another company's or person's cursor", async () => {
    const b = await callTool(companyB, "list_orders", {});
    expect(page(b).orders).toEqual([
      expect.objectContaining({ order_no: "SO-1", customer: "Gilgit Books", city: "Gilgit", order_total: "600.00" }),
    ]);
    expect(page(b).total_matching).toBe(1);

    // A's cursor is bound to A's company and user: B gets a refusal, and
    // nothing of A's.
    const aCursor = page(await callTool(companyA, "list_orders", { page_size: 2 })).next_cursor;
    const bWithA = await callTool(companyB, "list_orders", { page_size: 2, cursor: aCursor });
    expect(bWithA.isError).toBe(true);
    expect(textOf(bWithA)).toContain("made for another person or company");
    expect(JSON.stringify(bWithA)).not.toMatch(/Quetta|Karachi|Lahore|Peshawar|SO-10/);
    // So does another person in A's own company.
    const colleague = { ...companyA, userId: `user-${crypto.randomUUID()}` };
    expect(textOf(await callTool(colleague, "list_orders", { page_size: 2, cursor: aCursor }))).toContain("made for another person or company");
  });
});

describe("get_sales_summary", () => {
  it("by month: twelve months that add up to the year's revenue", async () => {
    const result = summary(await callTool(companyA, "get_sales_summary", { group_by: "month" }));
    expect(result.totals).toEqual({ orders: 60, units: expect.any(Number), revenue: "1703715.00", groups: 12 });
    expect(result.rows).toHaveLength(12);
    const months = result.rows.map((r) => String(r.month));
    expect(months).toEqual([...months].sort()); // oldest first
    const sum = result.rows.reduce((total, r) => total + Number(r.revenue), 0);
    expect(sum.toFixed(2)).toBe("1703715.00");
  });

  it("by month with a small limit: the most recent months, and totals for the whole period", async () => {
    const result = summary(await callTool(companyA, "get_sales_summary", { group_by: "month", limit: 3 }));
    expect(result.rows.map((r) => r.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(result.totals.revenue).toBe("1703715.00");
  });

  it("by customer: the same top customers as answer_business_question", async () => {
    const top = summary(await callTool(companyA, "get_sales_summary", { group_by: "customer", limit: 3 }));
    const best = (await callTool(companyA, "answer_business_question", { question: "best_customers", limit: 3 })).structuredContent as {
      rows: { customer: string; revenue: string }[];
    };
    expect(top.rows.map((r) => [r.customer, r.revenue])).toEqual(best.rows.map((r) => [r.customer, r.revenue]));
    expect(top.totals.groups).toBe(8);
  });

  it("by product: gives a product_id that list_orders can filter by", async () => {
    const top = summary(await callTool(companyA, "get_sales_summary", { group_by: "product", limit: 1 }));
    const [first] = top.rows;
    expect(first).toMatchObject({ product_id: expect.any(Number), product: expect.any(String) });
    const orders = page(await callTool(companyA, "list_orders", { product_id: first?.product_id, page_size: 50 }));
    expect(orders.total_matching).toBe(first?.orders);
  });

  it("counts only the caller's company", async () => {
    const b = summary(await callTool(companyB, "get_sales_summary", { group_by: "customer" }));
    expect(b.rows).toEqual([expect.objectContaining({ customer: "Gilgit Books", revenue: "600.00", share_percent: "100.0" })]);
    expect(b.totals).toEqual({ orders: 1, units: 4, revenue: "600.00", groups: 1 });
  });

  it("says plainly when a period has no sales", async () => {
    const result = await callTool(companyA, "get_sales_summary", { group_by: "month", from: "2020-01-01", to: "2020-12-31" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("No sales");
  });
});
