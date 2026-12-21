import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { embedForTests, TEST_MODEL, THRESHOLD } from "../src/embeddings";
import { replaceDocument, splitPolicy } from "../src/policies";
import retailDiscounts from "../policies/retail/discounts.md?raw";
import wholesaleDiscounts from "../policies/wholesale/discounts.md?raw";
import wholesaleReturns from "../policies/wholesale/returns.md?raw";
import { seedCompanyA } from "./fixtures";
import { callTool, confirmationTokenOf, newIdentity, textOf, type Identity, type ToolResult } from "./helpers";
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

  type Product = { name: string; description: string; similarity: number | null; product_id: number; matched_by: string[] };
  const productsOf = (r: ToolResult) => (r.structuredContent?.products ?? []) as Product[];

  // Hybrid search (src/search.ts): a code in a product's name is found by
  // words, which meaning alone misses.
  it("finds a product by the code in its name (6x1.5L), by words", async () => {
    const result = await callTool(shop, "find_products", { description: "What does the 6x1.5L cost?" });
    expect(result.structuredContent?.abstained).toBe(false);
    expect(productsOf(result)[0]).toMatchObject({ name: "Mineral water 6x1.5L" });
    expect(productsOf(result)[0]?.matched_by).toContain("words");
    expect(textOf(result)).toContain("by words");
  });

  // Found in Claude and ChatGPT after the deploy: "pack" is in the biscuits'
  // name AND description, so on word counts alone they beat the product the
  // code names. A code (a word with a digit in it) outranks common words.
  it.each([
    ["What does the 6x1.5L pack cost?", "Mineral water 6x1.5L"],
    ["Do we have the 950g pack?", "Black tea 950g"],
  ])("puts the product a code names first, above one that only shares a common word: %s", async (description, name) => {
    const result = await callTool(shop, "find_products", { description });
    expect(productsOf(result).map((p) => p.name)).toContain("Chocolate biscuits 12-pack");
    expect(productsOf(result)[0]).toMatchObject({ name, matched_by: ["words"] });
  });

  it("puts a product found by both meaning and words first, and says so", async () => {
    const result = await callTool(shop, "find_products", { description: "a sweet fruit drink for summer" });
    expect(productsOf(result)[0]).toMatchObject({ name: "Mango juice 1L", matched_by: ["meaning", "words"] });
    expect(productsOf(result)[0]?.similarity).toBeGreaterThanOrEqual(THRESHOLD[TEST_MODEL]!);
  });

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

describe("add_policy_document (admins only)", () => {
  const company = `org-${crypto.randomUUID()}`;
  const admin = newIdentity("admin", company);
  const member = newIdentity("member", company);
  const v1 = "# Delivery rules\n\nOwner: logistics.\n\n1. Orders confirmed before noon ship the same day.\n2. Delivery is free above 50 cartons.\n3. Remote areas take up to five days.";
  const v2 = "# Delivery rules\n\n1. Orders confirmed before 3 pm ship the same day.";

  const stored = () =>
    forTenant(admin, async (db) =>
      (await db.query<{ line: number; content: string }>("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery' ORDER BY line", [company])).rows,
    );

  it("refuses a member (403) before embedding or storing anything", async () => {
    const result = await callTool(member, "add_policy_document", { document_id: "delivery", text: v1 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Not allowed (403): only company admins can add or replace policy documents");
    expect(await stored()).toEqual([]);
  });

  it("splits one passage per numbered rule, with lines counted from the title, and search finds them", async () => {
    const result = await callTool(admin, "add_policy_document", { document_id: "delivery", text: v1 });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ document_id: "delivery", title: "Delivery rules", passages: 3, replaced: false, lines: [5, 6, 7] });
    expect((await stored()).map((r) => r.line)).toEqual([5, 6, 7]);
    const found = await callTool(member, "search_sales_policy", { question: "Is delivery free above 50 cartons?" });
    expect(passagesOf(found)[0]).toMatchObject({ citation: "Delivery rules, line 6" });
  });

  it("replaces the previous version in one go, once the user confirms: the old rules are gone", async () => {
    // Step 16: the first call replaces nothing and asks for a confirmation.
    const asked = await callTool(admin, "add_policy_document", { document_id: "delivery", text: v2 });
    expect(asked.structuredContent).toMatchObject({ replaced: false, previous_passages: 3, confirmation: { token: expect.any(String) } });
    expect(textOf(asked)).toContain('Replace your policy document "delivery"');
    expect((await stored()).map((r) => r.line)).toEqual([5, 6, 7]);
    const result = await callTool(admin, "add_policy_document", { document_id: "delivery", text: v2, confirmation: confirmationTokenOf(asked) });
    expect(result.structuredContent).toMatchObject({ passages: 1, replaced: true, previous_passages: 3, lines: [3] });
    expect(await stored()).toEqual([{ line: 3, content: "Orders confirmed before 3 pm ship the same day." }]);
  });

  it("leaves another company's document with the same ID alone", async () => {
    const other = newIdentity("admin");
    await callTool(other, "add_policy_document", { document_id: "delivery", text: "# Delivery rules\n\n1. We only deliver on Fridays." });
    // This company's version is untouched, and the other's search sees only its own.
    expect(await stored()).toEqual([{ line: 3, content: "Orders confirmed before 3 pm ship the same day." }]);
    const theirs = await callTool(other, "search_sales_policy", { question: "When do orders ship, what delivery days?" });
    for (const p of passagesOf(theirs)) expect(p.content).not.toContain("3 pm");
  });

  it.each([
    ["too large", "delivery", `# Delivery rules\n\n1. ${"Long rule. ".repeat(2_100)}`, "limit is 20000"],
    ["too many rules", "delivery", `# Delivery rules\n\n${Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n")}`, "limit is 100"],
    ["without numbered rules", "delivery", "# Delivery rules\n\nWe deliver when we can.", "No rules found"],
    ["with a bad document_id", "Delivery Rules!", v1, "document_id must be"],
  ])("refuses a document %s with a message that says how to fix it, and changes nothing", async (_, document_id, text, message) => {
    const result = await callTool(admin, "add_policy_document", { document_id, text });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(message);
    expect(await stored()).toEqual([{ line: 3, content: "Orders confirmed before 3 pm ship the same day." }]);
  });

  it("is marked as a write that replaces data, never read-only", async () => {
    const { tools } = await (await (await import("./helpers")).connectAs(admin)).listTools();
    expect(tools.find((t) => t.name === "add_policy_document")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    });
  });
});
