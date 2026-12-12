import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, embed, EmbeddingError, TEST_MODEL, THRESHOLD, WORKERS_AI_MODEL } from "../src/embeddings";
import { forTenant } from "../src/db";
import { PolicyInputError, replaceDocument, splitPolicy } from "../src/policies";
import { testEmbed } from "../src/test-embedder";
import retailDiscounts from "../policies/retail/discounts.md?raw";
import retailReturns from "../policies/retail/returns.md?raw";
import wholesaleCredit from "../policies/wholesale/credit-terms.md?raw";
import wholesaleDiscounts from "../policies/wholesale/discounts.md?raw";
import wholesaleReturns from "../policies/wholesale/returns.md?raw";

// Embeddings, the test embedder and the splitter: no network beyond this
// run's Neon branch. The real model is measured by npm run eval:retrieval.

const cosine = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0); // both have length 1
const sameRule = (a: string, b: string) => cosine(testEmbed(a), testEmbed(b));

describe("the test embedder (test-lexicon-v1)", () => {
  it("is the one the tests run with, so they never call Workers AI", async () => {
    expect(env.EMBEDDINGS).toBe("test");
    const { model, vectors } = await embed(env, ["A new customer may get at most 15% off."]);
    expect(model).toBe(TEST_MODEL);
    expect(vectors[0]).toHaveLength(DIMENSIONS);
  });

  it("gives the same 1,024 numbers for the same text, scaled to length 1", () => {
    const a = testEmbed("Refunds are paid within 7 days.");
    expect(testEmbed("Refunds are paid within 7 days.")).toEqual(a);
    expect(a).toHaveLength(DIMENSIONS);
    expect(Math.sqrt(a.reduce((s, x) => s + x * x, 0))).toBeCloseTo(1, 10);
  });

  it("puts a question in everyday words near the rule in the policy's words", () => {
    // "refund" is "return", "client" is "customer", "off" is "discount".
    expect(sameRule("Can a client get a refund?", "Unopened goods may be returned for a full refund.")).toBeGreaterThan(THRESHOLD[TEST_MODEL]!);
    expect(sameRule("How much off for a new client?", "A new customer may get at most 15% off their first order.")).toBeGreaterThan(
      sameRule("How much off for a new client?", "Invoices are due 30 days after delivery."),
    );
  });

  it("gives a question with no shared meaning a similarity below the threshold", () => {
    expect(sameRule("What is the weather in Karachi tomorrow?", "A new customer may get at most 15% off their first order.")).toBeLessThan(
      THRESHOLD[TEST_MODEL]!,
    );
    // Only small words: still a direction, and close to nothing.
    expect(testEmbed("the and of")).toHaveLength(DIMENSIONS);
  });
});

describe("checkVectors: fails loudly unless every vector has 1,024 numbers", () => {
  const good = Array.from({ length: DIMENSIONS }, (_, i) => (i === 0 ? 1 : 0));
  it.each([
    ["no data", {}, 1],
    ["too few vectors", { data: [good] }, 2],
    ["the wrong dimensions (a 768-number model)", { data: [good.slice(0, 768)] }, 1],
    ["a value that isn't a number", { data: [[Number.NaN, ...good.slice(1)]] }, 1],
    ["all zeros", { data: [good.map(() => 0)] }, 1],
  ])("refuses %s", (_, output, count) => {
    expect(() => checkVectors(output, count)).toThrow(EmbeddingError);
  });

  it("accepts the shape bge-m3 returns", () => {
    expect(checkVectors({ shape: [1, DIMENSIONS], data: [good] }, 1)).toEqual([good]);
  });

  // Pinned on purpose: a new threshold comes from a new run of
  // npm run eval:retrieval, not from an edit made to pass something else.
  it("knows the real model and uses the threshold tuned with the question set (0.56)", () => {
    expect(WORKERS_AI_MODEL).toBe("@cf/baai/bge-m3");
    expect(THRESHOLD[WORKERS_AI_MODEL]).toBe(0.56);
  });
});

describe("splitPolicy: one passage per rule, with its line", () => {
  it("counts lines from the file's first line, the title", () => {
    const doc = splitPolicy("discounts", wholesaleDiscounts);
    expect(doc.title).toBe("Discount rules");
    expect(doc.passages[0]).toEqual({ line: 5, content: "A new customer may get at most 15% off their first order." });
    expect(doc.passages.map((p) => p.line)).toEqual([5, 6, 7, 8, 9, 10]);
  });

  it("keeps the two companies' rules apart: 15% for wholesale, 10% for retail", () => {
    expect(splitPolicy("discounts", wholesaleDiscounts).passages[0]?.content).toContain("15%");
    expect(splitPolicy("discounts", retailDiscounts).passages[0]?.content).toContain("10%");
  });

  it("splits every policy file into numbered rules only (no title or owner line)", () => {
    for (const text of [wholesaleDiscounts, wholesaleReturns, wholesaleCredit, retailDiscounts, retailReturns]) {
      const doc = splitPolicy("doc", text);
      expect(doc.passages.length).toBeGreaterThanOrEqual(5);
      expect(doc.passages.every((p) => !p.content.startsWith("Owner"))).toBe(true);
    }
  });

  it.each([
    ["a bad document ID", "Discounts!", "# T\n1. A rule."],
    ["no numbered rules", "discounts", "# Discount rules\n\nBe nice to customers."],
    ["no title", "discounts", "1. A rule."],
    ["too many rules", "discounts", `# T\n${Array.from({ length: 101 }, (_, i) => `${i + 1}. Rule ${i}.`).join("\n")}`],
    ["too many characters", "discounts", `# T\n1. ${"x".repeat(20_001)}`],
  ])("refuses %s with a message that says how to fix it", (_, id, text) => {
    expect(() => splitPolicy(id, text)).toThrow(PolicyInputError);
  });
});

describe("replaceDocument: a new version replaces the old one, inside one company", () => {
  it("stores one row per rule with its model, then replaces them all", async () => {
    const ctx = { orgId: `org-embed-${crypto.randomUUID()}`, database: "HYPERDRIVE" };
    const store = async (text: string) => {
      const doc = splitPolicy("returns", text);
      const embeddings = await embed(env, doc.passages.map((p) => p.content));
      await forTenant(ctx, (db) => replaceDocument(db, ctx.orgId, "user-1", doc, embeddings), { write: true });
    };
    const stored = () =>
      forTenant(ctx, async (db) =>
        (await db.query<{ line: number; embedding_model: string; dims: number }>(
          "SELECT line, embedding_model, vector_dims(embedding) AS dims FROM policy_passages WHERE org_id = $1 ORDER BY line",
          [ctx.orgId],
        )).rows,
      );

    await store(wholesaleReturns);
    expect(await stored()).toEqual([5, 6, 7, 8, 9].map((line) => ({ line, embedding_model: TEST_MODEL, dims: DIMENSIONS })));

    // Version 2 has two rules: the old lines 7 to 9 must be gone.
    await store("# Returns policy\n\n1. Nothing opened comes back.\n2. Refunds take 7 days.");
    expect((await stored()).map((r) => r.line)).toEqual([3, 4]);
  });
});
