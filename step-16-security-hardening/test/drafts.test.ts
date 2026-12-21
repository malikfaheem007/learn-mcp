import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { SUBMIT_LOCK_MS, userStateOf } from "../src/user-state";
import { callConfirmed, callTool, connectAs, newIdentity, textOf, type Identity, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// The draft order tools (src/draft-tools.ts), called through the MCP server
// the way Claude or ChatGPT would. The draft lives in the user's UserState
// Durable Object; the order it becomes is checked in Neon with the owner's
// connection.
//
// Each test uses its own new user, so each starts with its own empty draft.

const company = newIdentity("member").orgId;
const rep = (): Identity => newIdentity("member", company);

const owner = <T>(sql: string, params: unknown[] = []): Promise<T[]> =>
  withOwner(async (db) => (await db.query(sql, params)).rows as T[]);
const orderCount = async () => (await owner<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [company]))[0]!.n;
const idOf = async (table: "customers" | "products", name: string) => {
  const column = table === "customers" ? "customer_id" : "product_id";
  const [row] = await owner<{ id: string }>(`SELECT ${column} AS id FROM ${table} WHERE org_id = $1 AND name = $2`, [company, name]);
  return Number(row!.id);
};

type View = {
  customer_id: number | null;
  customer: string | null;
  lines: { product_id: number; product: string | null; quantity: number; list_price: string | null; line_total: string | null }[];
  estimated_total: string | null;
  problems: string[];
};
const view = (r: ToolResult) => r.structuredContent as View;

let quetta: number; // Quetta Grocers
let sugar: number; // Sugar 1kg
let oil: number; // Cooking oil 5L, list price 2,950

beforeAll(async () => {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, company);
    await db.query("COMMIT");
  });
  quetta = await idOf("customers", "Quetta Grocers");
  sugar = await idOf("products", "Sugar 1kg");
  oil = await idOf("products", "Cooking oil 5L");
});

describe("the draft tools' contract", () => {
  it("marks each tool for what it does", async () => {
    const { tools } = await (await connectAs(rep())).listTools();
    const hints = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(hints("view_draft")).toMatchObject({ readOnlyHint: true });
    expect(hints("add_to_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(hints("clear_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(hints("submit_draft")).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });
});

describe("a draft built over several calls", () => {
  it("keeps the draft between calls, sets quantities, and becomes one order", async () => {
    const me = rep();
    const before = await orderCount();

    // Three separate requests, as three messages in a chat would be.
    expect((await callTool(me, "add_to_draft", { customer_id: quetta })).isError).toBeFalsy();
    await callTool(me, "add_to_draft", { lines: [{ product_id: sugar, quantity: 10 }] });
    const third = await callTool(me, "add_to_draft", { lines: [{ product_id: oil, quantity: 2 }, { product_id: sugar, quantity: 12 }] });

    // A line SETS the quantity (12, not 22), and the names and prices come
    // from the database.
    expect(view(third)).toMatchObject({
      customer: "Quetta Grocers",
      lines: expect.arrayContaining([
        expect.objectContaining({ product: "Sugar 1kg", quantity: 12 }),
        expect.objectContaining({ product: "Cooking oil 5L", quantity: 2, list_price: "2950.00", line_total: "5900.00" }),
      ]),
      problems: [],
    });
    expect(view(third).estimated_total).not.toBeNull();
    expect(await orderCount()).toBe(before); // nothing ordered yet

    // A fresh call (a new client) still finds it.
    expect(view(await callTool(me, "view_draft")).lines).toHaveLength(2);

    const submitted = await callTool(me, "submit_draft");
    expect(submitted.isError).toBeFalsy();
    expect(submitted.structuredContent).toMatchObject({ customer: "Quetta Grocers", units: 14, draft_cleared: true });
    expect(await orderCount()).toBe(before + 1);

    // Saved in Neon at the list price, and the draft is gone.
    const orderNo = submitted.structuredContent!.order_no as string;
    const [saved] = await owner<{ n: number }>(
      `SELECT count(*)::int AS n FROM order_items i JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
        WHERE o.org_id = $1 AND o.order_no = $2`,
      [company, orderNo],
    );
    expect(saved!.n).toBe(2);
    expect(view(await callTool(me, "view_draft"))).toMatchObject({ customer_id: null, lines: [] });
  });

  it("takes a product off with quantity 0, and says what is missing before submit", async () => {
    const me = rep();
    await callTool(me, "add_to_draft", { lines: [{ product_id: sugar, quantity: 1 }, { product_id: oil, quantity: 1 }] });
    const after = view(await callTool(me, "add_to_draft", { lines: [{ product_id: sugar, quantity: 0 }] }));
    expect(after.lines.map((l) => l.product)).toEqual(["Cooking oil 5L"]);
    expect(after.problems.join(" ")).toContain("No customer yet");

    const refused = await callTool(me, "submit_draft");
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("no customer");
  });

  it("refuses an empty draft, and clearing twice is fine", async () => {
    const me = rep();
    expect(textOf(await callTool(me, "submit_draft"))).toContain("no products");
    expect((await callTool(me, "clear_draft")).isError).toBeFalsy();
    expect((await callTool(me, "clear_draft")).isError).toBeFalsy();
  });
});

describe("what the draft refuses", () => {
  it("refuses a customer or product that isn't the company's, and leaves the draft as it was", async () => {
    const me = rep();
    await callTool(me, "add_to_draft", { customer_id: quetta, lines: [{ product_id: sugar, quantity: 5 }] });

    const badProduct = await callTool(me, "add_to_draft", { lines: [{ product_id: 999_999, quantity: 1 }] });
    expect(badProduct.isError).toBe(true);
    expect(textOf(badProduct)).toContain("Product 999999 not found in your company");
    const badCustomer = await callTool(me, "add_to_draft", { customer_id: 999_999 });
    expect(textOf(badCustomer)).toContain("Customer 999999 not found in your company");

    expect(view(await callTool(me, "view_draft"))).toMatchObject({ customer: "Quetta Grocers", lines: [{ product: "Sugar 1kg", quantity: 5 }] });
  });

  it("refuses the same product twice in one call, a future date and an empty call", async () => {
    const me = rep();
    const twice = await callTool(me, "add_to_draft", { lines: [{ product_id: sugar, quantity: 1 }, { product_id: sugar, quantity: 2 }] });
    expect(textOf(twice)).toContain("more than once");
    expect(textOf(await callTool(me, "add_to_draft", { order_date: "2999-01-01" }))).toContain("in the future");
    expect((await callTool(me, "add_to_draft", {})).isError).toBe(true);
    expect(view(await callTool(me, "view_draft")).lines).toEqual([]);
  });

  it("refuses more than 20 products on one draft", async () => {
    // The demo company has fewer than 21 products, so the object is filled
    // directly (it holds IDs only and never checks them; the tool does).
    const me = rep();
    const stub = userStateOf(me);
    const twenty = Array.from({ length: 20 }, (_, i) => ({ product_id: 900_000 + i, quantity: 1 }));
    expect((await stub.setDraft({ lines: twenty })).ok).toBe(true);
    expect(await stub.setDraft({ lines: [{ product_id: 900_020, quantity: 1 }] })).toEqual({ ok: false, reason: "too_many_lines" });
    // Changing a line already there is still fine.
    expect((await stub.setDraft({ lines: [{ product_id: 900_000, quantity: 5 }] })).ok).toBe(true);

    // Through the tool, a 21st real product gets the message to act on.
    const one = await callTool(me, "add_to_draft", { lines: [{ product_id: sugar, quantity: 1 }] });
    expect(textOf(one)).toContain("at most 20 products");
    expect((await stub.getDraft()).lines).toHaveLength(20);
  });
});

describe("submitting safely", () => {
  it("turns one draft into exactly one order when two submits arrive at the same moment", async () => {
    const me = rep();
    await callTool(me, "add_to_draft", { customer_id: quetta, lines: [{ product_id: oil, quantity: 1 }] });
    const before = await orderCount();

    const [first, second] = await Promise.all([callTool(me, "submit_draft"), callTool(me, "submit_draft")]);
    const created = [first, second].filter((r) => !r.isError);
    expect(created).toHaveLength(1);
    // The other was told the draft was busy or already gone, never "created".
    expect(textOf([first, second].find((r) => r.isError)!)).toMatch(/being submitted|no products/);
    expect(await orderCount()).toBe(before + 1);
  });

  it("keeps the draft when the order can't be saved, and lets go of it", async () => {
    const me = rep();
    // A product that is in the draft but gone from the catalog by submit time.
    const [temp] = await owner<{ id: string }>(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price)
       SELECT $1, max(product_id) + 1, min(category_id), 'Short-lived product', 10 FROM products WHERE org_id = $1
       RETURNING product_id AS id`,
      [company],
    );
    const tempId = Number(temp!.id);
    await callTool(me, "add_to_draft", { customer_id: quetta, lines: [{ product_id: tempId, quantity: 1 }] });
    await owner("DELETE FROM products WHERE org_id = $1 AND product_id = $2", [company, tempId]);

    const before = await orderCount();
    const failed = await callTool(me, "submit_draft");
    expect(failed.isError).toBe(true);
    expect(textOf(failed)).toContain("not found in your company");
    expect(textOf(failed)).toContain("The draft is unchanged");
    expect(await orderCount()).toBe(before);

    // Still there, and no longer held: it can be fixed straight away.
    const kept = view(await callTool(me, "view_draft"));
    expect(kept.lines).toEqual([expect.objectContaining({ product_id: tempId, product: null })]);
    expect(kept.problems.join(" ")).toContain(`Product ${tempId} is no longer in your company`);
    expect((await callTool(me, "add_to_draft", { lines: [{ product_id: tempId, quantity: 0 }] })).isError).toBeFalsy();
  });

  it("refuses changes while a submit holds the draft, and lets go after the lock time", async () => {
    const me = rep();
    await callTool(me, "add_to_draft", { customer_id: quetta, lines: [{ product_id: sugar, quantity: 1 }] });
    const stub = userStateOf(me);
    expect((await stub.beginSubmit()).ok).toBe(true);

    expect(textOf(await callTool(me, "add_to_draft", { lines: [{ product_id: oil, quantity: 1 }] }))).toContain("being submitted");
    expect(textOf(await callConfirmed(me, "clear_draft"))).toContain("being submitted");

    // A submit whose Worker died halfway: after the lock time, the draft is free.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE draft SET submitting_since = ? WHERE id = 1", Date.now() - SUBMIT_LOCK_MS - 1);
    });
    expect((await callTool(me, "add_to_draft", { lines: [{ product_id: oil, quantity: 1 }] })).isError).toBeFalsy();
  });
});
