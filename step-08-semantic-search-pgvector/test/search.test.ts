import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { embedForTests, TEST_MODEL, THRESHOLD } from "../src/embeddings";
import { replaceDocument, splitPolicy } from "../src/policies";
import retailDiscounts from "../policies/retail/discounts.md?raw";
import wholesaleDiscounts from "../policies/wholesale/discounts.md?raw";
import wholesaleReturns from "../policies/wholesale/returns.md?raw";
import { seedCompanyA } from "./fixtures";
import { callTool, newIdentity, textOf, type Identity, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// search_sales_policy and find_products, with the test embedder (no network).
// The real model's quality is measured by npm run eval:retrieval; these check
// the wiring: the company, the citations, the threshold, abstaining.

type Passage = { citation: string; document_id: string; title: string; line: number; content: string; similarity: number };
const passagesOf = (r: ToolResult) => (r.structuredContent?.passages ?? []) as Passage[];

// Loads policy files for a company, as npm run embed does, through the
// connector and row-level security.
async function load(who: Identity, files: [string, string][]): Promise<void> {
  for (const [id, text] of files) {
    const doc = splitPolicy(id, text);
    await forTenant(who, (db) => replaceDocument(db, who.orgId, "test", doc, embedForTests(doc.passages.map((p) => p.content))), { write: true });
  }
}

// Two companies with the same documents but their own rules: a wholesaler
// (15% for a new customer) and a retailer (10%), and nothing else.
const wholesale = newIdentity("member");
const retail = newIdentity("member");

beforeAll(async () => {
  await load(wholesale, [["discounts", wholesaleDiscounts], ["returns", wholesaleReturns]]);
  await load(retail, [["discounts", retailDiscounts]]);
});

describe("search_sales_policy", () => {
  it("returns cited passages: document, title, line and similarity, nearest first", async () => {
    const result = await callTool(wholesale, "search_sales_policy", { question: "How much discount can a new client get on their first order?" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ abstained: false, model: TEST_MODEL, threshold: THRESHOLD[TEST_MODEL] });
    const [first, ...rest] = passagesOf(result);
    expect(first).toMatchObject({ citation: "Discount rules, line 5", document_id: "discounts", line: 5 });
    expect(first?.content).toContain("15%");
    expect(passagesOf(result).length).toBeLessThanOrEqual(3);
    for (const p of rest) expect(p.similarity).toBeLessThanOrEqual(first!.similarity);
    // The text the model reads carries the citation and the rule to cite.
    expect(textOf(result)).toContain("(Discount rules, line 5)");
    expect(textOf(result)).toContain("cite");
  });

  it("finds the rule written in other words (refund -> returned, client -> customer)", async () => {
    const result = await callTool(wholesale, "search_sales_policy", { question: "Can a client get a refund for unopened goods?" });
    expect(passagesOf(result)[0]).toMatchObject({ document_id: "returns", line: 5 });
  });

  it("abstains below the threshold: no passages, abstained: true, and says the policies don't cover it", async () => {
    const result = await callTool(wholesale, "search_sales_policy", { question: "What is the weather in Karachi tomorrow?" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(result)).toContain("policies don't cover this");
    expect(textOf(result)).toContain("Don't answer from general knowledge");
  });

  it("gives each company its own rule for the same question", async () => {
    const question = { question: "How much discount can a new customer get on a first order?" };
    expect(passagesOf(await callTool(wholesale, "search_sales_policy", question))[0]?.content).toContain("15%");
    expect(passagesOf(await callTool(retail, "search_sales_policy", question))[0]?.content).toContain("10%");
  });

  it("never returns another company's passage, even for that passage's own words", async () => {
    // The retailer's rule, word for word: the closest passage in the whole
    // database, but it belongs to another company.
    const result = await callTool(wholesale, "search_sales_policy", { question: "A new customer may get at most 10% off their first order." });
    expect(passagesOf(result).length).toBeGreaterThan(0);
    for (const p of passagesOf(result)) expect(p.content).not.toContain("10% off their first order");
    // And the other way round.
    const back = await callTool(retail, "search_sales_policy", { question: "Can a client get a refund for unopened goods?" });
    for (const p of passagesOf(back)) expect(p.document_id).not.toBe("returns");
  });

  it("says an admin must load the policies when the company has none", async () => {
    const result = await callTool(newIdentity("member"), "search_sales_policy", { question: "Can I give 15% off?" });
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(result)).toContain("no sales policies loaded");
  });

  it("refuses to compare with passages from another model, and says to run npm run embed", async () => {
    const old = newIdentity("member");
    await withOwner(async (db) => {
      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [old.orgId]);
      await db.query("INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', 'Discount rules', 'test')", [old.orgId]);
      await db.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
         VALUES ($1, 'discounts', 5, 'At most 15% off.', array_fill(0.03::real, ARRAY[1024])::vector, 'some-older-model')`,
        [old.orgId],
      );
      await db.query("COMMIT");
    });
    const result = await callTool(old, "search_sales_policy", { question: "Can I give 15% off?" });
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(result)).toContain("some-older-model");
    expect(textOf(result)).toContain("npm run embed");
  });

  it("refuses a question that is empty or far too long", async () => {
    expect((await callTool(wholesale, "search_sales_policy", { question: " " })).isError).toBe(true);
    expect((await callTool(wholesale, "search_sales_policy", { question: "x".repeat(501) })).isError).toBe(true);
  });
});

describe("find_products", () => {
  const shop = newIdentity("member");
  beforeAll(() =>
    withOwner(async (db) => {
      await db.query("BEGIN");
      await seedCompanyA(db, shop.orgId); // the demo catalog, descriptions embedded
      await db.query("COMMIT");
    }),
  );

  type Product = { name: string; description: string; similarity: number; product_id: number };
  const productsOf = (r: ToolResult) => (r.structuredContent?.products ?? []) as Product[];

  it("finds a product by what it is for, with the description it matched", async () => {
    const result = await callTool(shop, "find_products", { description: "a sweet fruit drink for summer" });
    expect(result.isError).toBeFalsy();
    expect(productsOf(result)[0]).toMatchObject({ name: "Mango juice 1L" });
    expect(productsOf(result)[0]?.description).toContain("mango");
    expect(textOf(result)).toContain("product_id");
  });

  it("abstains when nothing in the catalog is close", async () => {
    const result = await callTool(shop, "find_products", { description: "spare tyre for a motorbike" });
    expect(result.structuredContent).toMatchObject({ abstained: true, products: [] });
  });

  it("returns at most `limit` products", async () => {
    const result = await callTool(shop, "find_products", { description: "rice flour sugar oil tea for cooking", limit: 2 });
    expect(productsOf(result).length).toBeLessThanOrEqual(2);
  });
});
