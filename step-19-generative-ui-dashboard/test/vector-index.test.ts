import { env } from "cloudflare:workers";
import type { Client } from "pg";
import { describe, expect, it } from "vitest";
import { embedForTests, TEST_MODEL, vectorLiteral } from "../src/embeddings";
import { searchPolicies } from "../src/search";
import { testEmbed } from "../src/test-embedder";
import { newIdentity } from "./helpers";
import { withOwner } from "./owner-db";

// The HNSW indexes of migration 0010, and why src/search.ts turns on
// hnsw.iterative_scan.
//
// An HNSW index holds every company's vectors in one graph. It finds the
// nearest vectors first and only then does org_id = $1 drop the other
// companies' rows. This test builds the worst case: a big company with 300
// passages that all sit right next to the question, and a small company with
// 3. Asked for 3 rows, the index meets the big company's 300 first. Without
// the iterative scan, the small company gets fewer than 3 rows (here, none):
// a false abstention. With it, the index keeps walking until it has 3.

const QUESTION = "How much discount can a new customer get on a first order?";

async function addPassages(db: Client, org: string, texts: string[]): Promise<void> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  await db.query(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', 'Discount rules', 'test')`, [org]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, 'discounts', n, t, e::vector, $4 FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS x (t, e, n)`,
    [org, texts, texts.map((t) => vectorLiteral(testEmbed(t))), TEST_MODEL],
  );
}

describe("vector indexes (migration 0010)", () => {
  it.each([
    ["shared", () => env.TEST_OWNER_DATABASE_URL],
    ["dedicated", () => env.TEST_DEDICATED_OWNER_DATABASE_URL],
  ])("the %s database has an HNSW cosine index on both embedding columns", async (_name, url) => {
    const indexes = await withOwner(
      (db) =>
        db.query<{ indexname: string; indexdef: string }>(
          "SELECT indexname, indexdef FROM pg_indexes WHERE indexname IN ('policy_passages_embedding_hnsw', 'products_description_embedding_hnsw') ORDER BY 1",
        ),
      url(),
    );
    expect(indexes.rows.map((r) => r.indexname)).toEqual(["policy_passages_embedding_hnsw", "products_description_embedding_hnsw"]);
    for (const r of indexes.rows) expect(r.indexdef).toMatch(/USING hnsw \((embedding|description_embedding) vector_cosine_ops\)/);
  });

  it("strict_order keeps a small company's rows when the index meets another company's first", async () => {
    const big = newIdentity("member").orgId;
    const small = newIdentity("member").orgId;
    const question = embedForTests([QUESTION]);

    await withOwner(async (db) => {
      await db.query("BEGIN");
      try {
        // 300 near-copies of the question for the big company; 3 plainer
        // rules for the small one.
        await addPassages(db, big, Array.from({ length: 300 }, (_, i) => `${QUESTION} Case ${i}.`));
        await addPassages(db, small, [
          "A new customer may get at most 15% off a first order.",
          "A returning customer may get at most 10% off.",
          "Discounts above these limits need the manager's approval.",
        ]);
        // Make the planner use the vector index, as it would on a big table,
        // and keep the index's candidate list short (40 by default).
        await db.query("SET LOCAL enable_seqscan = off");
        await db.query("SET LOCAL enable_bitmapscan = off");
        await db.query("SET LOCAL enable_sort = off");
        await db.query("SET LOCAL hnsw.ef_search = 10");

        const sql = `SELECT p.line FROM policy_passages p
                      WHERE p.org_id = $1 AND p.embedding_model = $3
                      ORDER BY p.embedding <=> $2::vector LIMIT 3`;
        const params = [small, vectorLiteral(question.vectors[0]!), TEST_MODEL];
        const plan = (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF) ${sql}`, params)).rows.map((r) => r["QUERY PLAN"]).join("\n");
        expect(plan).toContain("policy_passages_embedding_hnsw");

        // Without the iterative scan: the index's 10 candidates are all the
        // big company's, so the filter leaves fewer than 3.
        await db.query("SET LOCAL hnsw.iterative_scan = off");
        const without = await db.query(sql, params);
        expect(without.rows.length).toBeLessThan(3);

        // searchPolicies sets strict_order itself (for this transaction), and
        // finds the small company's own rule...
        const result = await searchPolicies(db, small, question);
        expect(result.hits[0]?.line).toBe(1);
        // ...and with that setting the same query now gets all 3 rows.
        const all = await db.query(sql, params);
        expect(all.rows).toHaveLength(3);
      } finally {
        await db.query("ROLLBACK");
      }
    });
  });
});
