// Search by meaning (book lessons 19.13 to 19.15): the queries behind
// search_sales_policy and find_products.
//
// Each search:
// - runs inside forTenant, so row-level security shows only the signed-in
//   company's rows, AND filters by org_id = $1 itself (two guards, and
//   test/query-check.test.ts checks the second one with RLS out of the way);
// - compares only vectors from the SAME model as the question's, because
//   distances between two models' numbers mean nothing;
// - orders by the distance operator itself (embedding <=> $2), nearest
//   first, with a LIMIT: the only form a vector index can serve. Ordering by
//   "similarity DESC" would give the same rows but could never use one;
// - returns the nearest rows as CANDIDATES. Whether any of them is close
//   enough is decided against the model's threshold, below which the tools
//   abstain ("the nearest passage is a candidate, not an answer").

import type { Db } from "./db";
import { THRESHOLD, vectorLiteral, type Embeddings } from "./embeddings";

export const POLICY_RESULTS = 3;

export interface PassageHit {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductHit {
  product_id: number;
  name: string;
  category: string;
  list_price: string;
  description: string;
  similarity: number;
}

// Why a search came back empty, so the tool can say what to do about it.
export type Empty =
  | { kind: "none-loaded" } // the company has no passages (or embedded products) at all
  | { kind: "other-model"; models: string[] } // it has some, embedded by another model
  | { kind: "below-threshold"; best: number }; // nothing close enough

export interface SearchResult<T> {
  model: string;
  threshold: number;
  hits: T[];
  empty: Empty | null;
}

// Similarity is 1 - cosine distance: 1 is the same direction, 0 unrelated.
// Three decimals are plenty for a person or a model to compare.
const round = (x: number) => Math.round(x * 1000) / 1000;

export function thresholdFor(model: string): number {
  const threshold = THRESHOLD[model];
  if (threshold === undefined) throw new Error(`No threshold for the model ${model}: add one to THRESHOLD in src/embeddings.ts.`);
  return threshold;
}

// Keeps the candidates at or above the threshold, or says why there are none.
async function decide<T extends { similarity: number }>(
  candidates: T[],
  model: string,
  modelsInUse: () => Promise<string[]>,
): Promise<SearchResult<T>> {
  const threshold = thresholdFor(model);
  const rounded = candidates.map((c) => ({ ...c, similarity: round(c.similarity) }));
  const hits = rounded.filter((c) => c.similarity >= threshold);
  if (hits.length > 0) return { model, threshold, hits, empty: null };
  if (rounded.length > 0) return { model, threshold, hits, empty: { kind: "below-threshold", best: rounded[0]!.similarity } };
  const models = await modelsInUse();
  return { model, threshold, hits, empty: models.length > 0 ? { kind: "other-model", models } : { kind: "none-loaded" } };
}

// The company's policy passages nearest to the question.
export async function searchPolicies(db: Db, orgId: string, question: Embeddings, limit = POLICY_RESULTS): Promise<SearchResult<PassageHit>> {
  const { rows } = await db.query<PassageHit>(
    `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`,
    [orgId, vectorLiteral(question.vectors[0]!), question.model, limit],
  );
  return decide(rows, question.model, async () =>
    (
      await db.query<{ model: string }>("SELECT DISTINCT embedding_model AS model FROM policy_passages WHERE org_id = $1 ORDER BY 1", [orgId])
    ).rows.map((r) => r.model),
  );
}

// The company's products whose descriptions are nearest to what was asked for.
export async function searchProducts(db: Db, orgId: string, wanted: Embeddings, limit: number): Promise<SearchResult<ProductHit>> {
  const { rows } = await db.query<ProductHit & { product_id: string }>(
    `SELECT p.product_id, p.name, c.name AS category, p.list_price::text AS list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, vectorLiteral(wanted.vectors[0]!), wanted.model, limit],
  );
  // bigint comes back as text from pg; product IDs are small.
  const hits = rows.map((r) => ({ ...r, product_id: Number(r.product_id) }));
  return decide(hits, wanted.model, async () =>
    (
      await db.query<{ model: string }>(
        "SELECT DISTINCT description_model AS model FROM products WHERE org_id = $1 AND description_model IS NOT NULL ORDER BY 1",
        [orgId],
      )
    ).rows.map((r) => r.model),
  );
}
