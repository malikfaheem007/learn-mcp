import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { withClient } from "../src/db";
import { QUESTION_NAMES } from "../src/questions";
import { connectAs, newIdentity } from "./helpers";

// The three read-only sales tools, called through the MCP server the way
// Claude or ChatGPT would, on this run's own Neon branch.
//
// Three companies:
//   A  a copy of the demo company (the seed script), so its answers are known
//   B  one small sale of its own, using the SAME row IDs as A (1), so a query
//      that forgot the company would mix the two up and fail these tests
//   C  no data at all

const companyA = newIdentity("member");
const companyB = newIdentity("member");
const companyC = newIdentity("member");

// For tests that call a tool once per question: each call opens its own
// connection to Neon, so ten of them take longer than Vitest's 5 seconds.
const LOOP_TIMEOUT = 60_000;

type Result = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

// Calls a tool as `identity`. Input the server rejects comes back as an error
// result here, whether the SDK reports it as a result or throws.
async function call(identity: typeof companyA, name: string, args: Record<string, unknown>): Promise<Result> {
  const client = await connectAs(identity);
  try {
    return (await client.callTool({ name, arguments: args })) as Result;
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: String(error) }] };
  }
}

const textOf = (result: Result) => result.content.map((c) => c.text ?? "").join("\n");
const rowsOf = (result: Result) => (result.structuredContent?.rows ?? []) as Record<string, unknown>[];

beforeAll(async () => {
  await withClient(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, companyA.orgId);
    const b = companyB.orgId;
    await db.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')`, [b]);
    await db.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 1, 1, 'Notebook A5', 150)`,
      [b],
    );
    await db.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Gilgit Books', 'orders@gilgitbooks.example', 'Gilgit')`,
      [b],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-1', 1, '2026-11-02')`,
      [b],
    );
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 4, 150)`,
      [b],
    );
    await db.query("COMMIT");
  });
});

describe("the sales tools' contract", () => {
  it("lists three read-only tools that take no SQL and no company", async () => {
    const { tools } = await (await connectAs(companyA)).listTools();
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
      expect(tool?.annotations?.destructiveHint, name).toBe(false);
      const inputs = Object.keys(tool?.inputSchema.properties ?? {});
      expect(inputs.filter((key) => /sql|query|org|company|user|tenant/i.test(key)), name).toEqual([]);
    }
  });

  it("offers exactly ten named questions", async () => {
    const { tools } = await (await connectAs(companyA)).listTools();
    const question = (tools.find((t) => t.name === "answer_business_question")?.inputSchema.properties as Record<
      string,
      { enum?: string[] }
    >)?.question;
    expect(question?.enum).toEqual([...QUESTION_NAMES]);
    expect(question?.enum).toHaveLength(10);
  });

  it("refuses a question that isn't on the list", async () => {
    const result = await call(companyA, "answer_business_question", { question: "SELECT * FROM customers" });
    expect(result.isError).toBe(true);
  });

  it("refuses a backwards period with a clear error", async () => {
    const result = await call(companyA, "answer_business_question", {
      question: "monthly_revenue",
      from: "2026-11-30",
      to: "2026-11-01",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("backwards");
  });
});

describe("answer_business_question", () => {
  // Ten calls, each with its own connection to Neon, so it gets more time.
  it("answers every one of the ten questions", { timeout: LOOP_TIMEOUT }, async () => {
    for (const question of QUESTION_NAMES) {
      const result = await call(companyA, "answer_business_question", { question });
      expect(result.isError, `${question}: ${textOf(result)}`).toBeFalsy();
      expect(rowsOf(result).length, question).toBeGreaterThan(0);
    }
  });

  it("gives the same totals as the spreadsheet", async () => {
    const [summary] = rowsOf(await call(companyA, "answer_business_question", { question: "order_summary" }));
    expect(summary).toMatchObject({ orders: 60, revenue: "1703715.00", first_order_date: "2025-12-01" });
  });

  it("answers for a period: who bought the most in November 2026", async () => {
    const result = await call(companyA, "answer_business_question", {
      question: "best_customers",
      from: "2026-11-01",
      to: "2026-11-30",
      limit: 1,
    });
    expect(rowsOf(result)).toEqual([{ customer: "Peshawar Wholesale", city: "Peshawar", orders: 2, revenue: "85450.00" }]);
  });

  it("shows the price change that unit_price keeps", async () => {
    const rows = rowsOf(await call(companyA, "answer_business_question", { question: "price_changes" }));
    expect(rows.map((r) => [r.product, r.sold_at, r.list_price_now])).toEqual([
      ["Cooking oil 5L", "2750.00", "2950.00"],
      ["Cooking oil 5L", "2950.00", "2950.00"],
    ]);
  });

  it("says so plainly when the company has no sales", async () => {
    const result = await call(companyC, "answer_business_question", { question: "best_customers" });
    expect(result.isError).toBeFalsy();
    expect(rowsOf(result)).toEqual([]);
    expect(textOf(result)).toContain("no sales");
  });
});

describe("company isolation", () => {
  it("answers each company from its own rows only, though their IDs are the same", { timeout: LOOP_TIMEOUT }, async () => {
    const b = await call(companyB, "answer_business_question", { question: "best_customers" });
    expect(rowsOf(b)).toEqual([{ customer: "Gilgit Books", city: "Gilgit", orders: 1, revenue: "600.00" }]);

    const a = await call(companyA, "answer_business_question", { question: "best_customers", limit: 25 });
    expect(rowsOf(a)).toHaveLength(8);
    expect(JSON.stringify(a)).not.toContain("Gilgit");

    // Every question, as company B, mentions none of company A's customers.
    for (const question of QUESTION_NAMES) {
      const result = await call(companyB, "answer_business_question", { question });
      expect(JSON.stringify(result), question).not.toMatch(/Quetta|Karachi|Lahore|Peshawar|Basmati/);
    }
  });

  it("ignores a company ID the model slips into the arguments", async () => {
    const result = await call(companyB, "answer_business_question", { question: "order_summary", org_id: companyA.orgId });
    // Either the extra argument is refused, or it is ignored and B still sees only B.
    if (!result.isError) expect(rowsOf(result)[0]).toMatchObject({ orders: 1, revenue: "600.00" });
  });

  it("counts only the caller's rows in describe_schema", async () => {
    const counts = async (identity: typeof companyA) => {
      const result = await call(identity, "describe_schema", { include_flat_sheet: true });
      const tables = result.structuredContent?.tables as { name: string; rows_in_your_company: number }[];
      return Object.fromEntries(tables.map((t) => [t.name, t.rows_in_your_company]));
    };
    expect(await counts(companyA)).toEqual({
      customers: 8,
      categories: 4,
      products: 11,
      orders: 60,
      order_items: 131,
      "staging.flat_sales": 128,
    });
    expect(await counts(companyB)).toMatchObject({ customers: 1, order_items: 1, "staging.flat_sales": 0 });
    expect(Object.values(await counts(companyC)).every((n) => n === 0)).toBe(true);
  });

  it("compares designs on the caller's rows only", async () => {
    const result = await call(companyB, "compare_designs", { question: "customer_cities" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.normalized).toEqual([{ label: "Gilgit Books", value: "Gilgit" }]);
    expect(result.structuredContent?.flat).toEqual([]);
    expect(textOf(result)).toContain("no rows in staging.flat_sales");
  });
});

describe("describe_schema", () => {
  it("describes the five tables, with the company in every key", async () => {
    const result = await call(companyA, "describe_schema", {});
    const tables = result.structuredContent?.tables as {
      name: string;
      primary_key: string;
      foreign_keys: string[];
      columns: { name: string }[];
    }[];
    expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    for (const table of tables) {
      expect(table.primary_key, table.name).toMatch(/^PRIMARY KEY \(org_id, /);
      for (const fk of table.foreign_keys) expect(fk, table.name).toMatch(/^FOREIGN KEY \(org_id, /);
    }
    const orderItems = tables.find((t) => t.name === "order_items");
    expect(orderItems?.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "product_id", "quantity", "unit_price"]);
    // Structure only: no sample rows anywhere in the answer.
    expect(JSON.stringify(result)).not.toContain("Quetta");
  });
});

describe("compare_designs", () => {
  it("finds the customer the spreadsheet puts in two cities", async () => {
    const result = await call(companyA, "compare_designs", { question: "customer_cities" });
    expect(result.structuredContent?.differences).toEqual([
      { label: "Quetta Grocers", flat: "Islamabad, Quetta", normalized: "Islamabad" },
    ]);
    expect(textOf(result)).toContain("Update anomaly");
  });

  it("finds the product in two categories and the cells that hold lists", async () => {
    const result = await call(companyA, "compare_designs", { question: "product_categories" });
    const differences = result.structuredContent?.differences as { label: string; flat: string; normalized: string }[];
    expect(differences).toContainEqual({ label: "Mango juice 1L", flat: "Beverages; Juices", normalized: "Beverages" });
    expect(differences.filter((d) => d.label.includes(",") && d.normalized === null)).toHaveLength(3);
  });

  it("finds the customer the email typo splits in two", async () => {
    const result = await call(companyA, "compare_designs", { question: "best_customers" });
    expect(result.structuredContent?.differences).toContainEqual({
      label: "Hyderabad Store <hs@hyderabad-store.example>",
      flat: "8550.00",
      normalized: null,
    });
  });

  it("splits revenue differently, but both designs add up to the same total", async () => {
    const result = await call(companyA, "compare_designs", { question: "revenue_by_category" });
    const total = (rows: unknown) =>
      (rows as { value: string }[]).reduce((sum, r) => sum + Math.round(Number(r.value) * 100), 0);
    expect(total(result.structuredContent?.flat)).toBe(170371500);
    expect(total(result.structuredContent?.normalized)).toBe(170371500);
    expect((result.structuredContent?.differences as unknown[]).length).toBeGreaterThan(0);
  });
});
