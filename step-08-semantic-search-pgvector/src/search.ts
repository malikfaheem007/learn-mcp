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

// When the planner uses an HNSW index (migration 0010), the index returns the
// nearest vectors of EVERY company, and org_id = $1 then drops the others'.
// Without this, a company whose rows are a small share of the table could get
// fewer rows than asked for, even none: a false abstention. strict_order makes
// the index keep walking, in distance order, until it has enough rows that
// pass the filter. set_config(..., true) lasts only for this transaction, so
// a pooled connection doesn't carry it to the next request.
async function scanUntilEnough(db: Db): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

// The company's policy passages nearest to the question.
export async function searchPolicies(db: Db, orgId: string, question: Embeddings, limit = POLICY_RESULTS): Promise<SearchResult<PassageHit>> {
  await scanUntilEnough(db);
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

// Products are found by meaning AND by words: hybrid search (lesson 19.14).
// Meaning finds "something sweet to drink" from a description; it misses a
// code such as "6x1.5L" or "950g", which only the product's name carries and
// which an embedding doesn't keep. Words find exactly those. The question set
// in evals/product-codes.json showed it (npm run eval:product-codes): words
// put all three code questions in the top three where meaning abstained on
// every one, and merging lost nothing on the questions asked by meaning.
//
// The two lists are merged by reciprocal rank fusion: each product scores
// 1/(60 + its rank) in each list, summed, so a product both searches found
// comes first, and neither list's raw numbers (similarity, ts_rank) need to
// be comparable. A meaning match counts only at or above the threshold; a
// word match always counts, because the word is really there.
export const RRF_K = 60;

export type MatchedBy = "meaning" | "words";

export interface ProductMatch extends Omit<ProductHit, "similarity"> {
  // null when the product's description has no embedding from this model.
  similarity: number | null;
  matched_by: MatchedBy[];
}

const PRODUCT_COLUMNS = `p.product_id, p.name, c.name AS category, p.list_price::text AS list_price, p.description`;

export async function searchProducts(db: Db, orgId: string, wanted: Embeddings, words: string, limit: number): Promise<SearchResult<ProductMatch>> {
  const vector = vectorLiteral(wanted.vectors[0]!);
  await scanUntilEnough(db);

  // 1. By meaning: the nearest descriptions, then the threshold (decide).
  const { rows: near } = await db.query<ProductHit & { product_id: string }>(
    `SELECT ${PRODUCT_COLUMNS}, 1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, vector, wanted.model, limit],
  );
  // bigint comes back as text from pg; product IDs are small.
  const byMeaning = await decide(
    near.map((r) => ({ ...r, product_id: Number(r.product_id) })),
    wanted.model,
    async () =>
      (
        await db.query<{ model: string }>(
          "SELECT DISTINCT description_model AS model FROM products WHERE org_id = $1 AND description_model IS NOT NULL ORDER BY 1",
          [orgId],
        )
      ).rows.map((r) => r.model),
  );

  // 2. By words: Postgres full-text search over the name and description.
  // plainto_tsquery turns the request into words joined by & (all must
  // match); swapping in | lets any of them match. A request of only small
  // words ("the", "a") becomes an empty query, which matches nothing.
  //
  // Order: products matching one of the request's CODES first (a word with a
  // digit in it, such as 6x1.5l or 950g), then ts_rank (more matching words
  // first). Without the first rule, "What does the 6x1.5L pack cost?" put the
  // biscuits first: "pack" is in their name AND description, two matches,
  // against one for the mineral water the code names. Found in Claude and
  // ChatGPT after the first deploy.
  const { rows: worded } = await db.query<ProductHit & { product_id: string; similarity: number | null }>(
    `WITH request AS (
       SELECT CAST(replace(plainto_tsquery('english', $2)::text, '&', '|') AS tsquery) AS any_word,
              CAST(NULLIF(array_to_string(ARRAY(
                SELECT quote_literal(word) FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS word
                 WHERE word ~ '[0-9]'), ' | '), '') AS tsquery) AS codes
     )
     SELECT ${PRODUCT_COLUMNS},
            CASE WHEN p.description_model = $4 THEN 1 - (p.description_embedding <=> $3::vector) END AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id,
            request r,
            to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) AS doc
      WHERE p.org_id = $1
        AND doc @@ r.any_word
      ORDER BY coalesce(doc @@ r.codes, false) DESC, ts_rank(doc, r.any_word) DESC, p.product_id
      LIMIT $5`,
    [orgId, words, vector, wanted.model, limit],
  );

  // 3. Merged by reciprocal rank fusion.
  const merged = new Map<number, ProductMatch & { score: number }>();
  const add = (hit: ProductHit | (Omit<ProductHit, "similarity"> & { similarity: number | null }), by: MatchedBy, rank: number) => {
    const id = Number(hit.product_id);
    const entry = merged.get(id) ?? {
      ...hit,
      product_id: id,
      similarity: hit.similarity === null ? null : round(hit.similarity),
      matched_by: [],
      score: 0,
    };
    entry.matched_by.push(by);
    entry.score += 1 / (RRF_K + rank + 1);
    merged.set(id, entry);
  };
  byMeaning.hits.forEach((hit, rank) => add(hit, "meaning", rank));
  worded.forEach((hit, rank) => add(hit, "words", rank));
  const hits = [...merged.values()]
    .sort((a, b) => b.score - a.score || a.product_id - b.product_id)
    .slice(0, limit)
    .map(({ score: _score, ...hit }) => hit);

  // Nothing either way: say why, as the search by meaning saw it.
  if (hits.length === 0) return { ...byMeaning, hits: [] };
  return { model: byMeaning.model, threshold: byMeaning.threshold, hits, empty: null };
}
