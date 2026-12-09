// Search by words beside search by meaning, for products (book lesson 19.14).
//
//   npm run eval:product-codes -- <org id>                   bge-m3, the dev databases
//   npm run eval:product-codes -- <org id> --embedder test   no network
//
// For each question in evals/product-codes.json it ranks the company's
// products three ways and prints the top three of each:
//   meaning  cosine similarity to each product's description, as find_products
//            does (the vectors are made here, in memory: nothing is written);
//   words    Postgres full-text search over the name and description, any word
//            of the question counting, ranked by ts_rank;
//   hybrid   both lists merged by reciprocal rank fusion (RRF): each product
//            scores 1/(60 + its rank) in each list, summed.
// Each list holds only what a tool would SHOW: meaning matches at or above
// the threshold (below it find_products abstains), and word matches.
// Then it counts how often the expected product comes first, and in the top
// three, for the code questions and the meaning questions separately. Hybrid
// search is worth adding only if it wins the code questions without losing
// the meaning ones.
//
// Read-only: one READ ONLY transaction with the company set.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { embedderName, MODEL_OF, THRESHOLD } from "../src/embeddings.ts";
import { cosineSimilarity } from "../evals/score.ts";
import { databaseOf, embedderFor } from "./embed.ts";

interface CodeQuestion {
  id: string;
  kind: "code" | "meaning";
  question: string;
  expect: string;
}

const EVALS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "evals");
// The usual RRF constant: it keeps one list's first place from swamping the other.
const RRF_K = 60;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const orgId = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(orgId)) throw new Error("Give a company's org ID: npm run eval:product-codes -- <org id>");
  const embedder = embedderName(value("--embedder") ?? "workers-ai");
  const model = MODEL_OF[embedder];
  const sharedUrl = process.env.DATABASE_URL ?? "";
  if (!sharedUrl.startsWith("postgres")) throw new Error("DATABASE_URL is not set: see .env.step-09-dev.");

  const { questions } = JSON.parse(readFileSync(path.join(EVALS_DIR, "product-codes.json"), "utf8")) as { questions: CodeQuestion[] };
  const database = await databaseOf(sharedUrl, orgId);
  const db = new Client({ connectionString: database.url });
  db.on("error", (error) => console.error("Postgres connection error:", error.message));
  await db.connect();

  const byWords = new Map<string, string[]>();
  let products: { name: string; description: string }[];
  try {
    await db.query("BEGIN READ ONLY");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    products = (
      await db.query<{ name: string; description: string }>(
        "SELECT name, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
        [orgId],
      )
    ).rows;
    for (const q of questions) {
      // The same search by words as find_products (src/search.ts, step 2 of
      // searchProducts): any word of the question may match; products
      // matching one of its codes (a word with a digit, such as 950g) come
      // first, then ts_rank prefers more matching words. Change one, change both.
      const { rows } = await db.query<{ name: string }>(
        `WITH request AS (
           SELECT CAST(replace(plainto_tsquery('english', $2)::text, '&', '|') AS tsquery) AS any_word,
                  CAST(NULLIF(array_to_string(ARRAY(
                    SELECT quote_literal(word) FROM unnest(tsvector_to_array(to_tsvector('english', $2))) AS word
                     WHERE word ~ '[0-9]'), ' | '), '') AS tsquery) AS codes
         )
         SELECT p.name
           FROM products p, request r, to_tsvector('english', p.name || ' ' || coalesce(p.description, '')) AS doc
          WHERE p.org_id = $1
            AND doc @@ r.any_word
          ORDER BY coalesce(doc @@ r.codes, false) DESC, ts_rank(doc, r.any_word) DESC, p.product_id`,
        [orgId, q.question],
      );
      byWords.set(q.id, rows.map((r) => r.name));
    }
    await db.query("COMMIT");
  } finally {
    await db.end();
  }
  if (products.length === 0) throw new Error(`Company ${orgId} has no described products: seed it first with npm run db:seed.`);

  const embedded = await embedderFor(embedder)([...products.map((p) => p.description), ...questions.map((q) => q.question)]);
  const productVectors = embedded.vectors.slice(0, products.length);
  const threshold = THRESHOLD[model]!;

  type Ranked = { name: string; score: number }[];
  const tally = { meaning: { code: [0, 0], meaning: [0, 0] }, words: { code: [0, 0], meaning: [0, 0] }, hybrid: { code: [0, 0], meaning: [0, 0] } };
  const count = (method: keyof typeof tally, q: CodeQuestion, ranked: Ranked) => {
    if (ranked[0]?.name === q.expect) tally[method][q.kind][0]!++;
    if (ranked.slice(0, 3).some((r) => r.name === q.expect)) tally[method][q.kind][1]!++;
  };
  const show = (ranked: Ranked, digits: number) => ranked.slice(0, 3).map((r) => `${r.name} ${r.score.toFixed(digits)}`).join(" | ") || "(nothing)";

  console.log(`Products of ${orgId} on ${database.name}: ${products.length}. Meaning by ${model} (threshold ${threshold}); words by Postgres full-text.\n`);
  questions.forEach((q, i) => {
    const qv = embedded.vectors[products.length + i]!;
    const nearest: Ranked = products
      .map((p, j) => ({ name: p.name, score: cosineSimilarity(qv, productVectors[j]!) }))
      .sort((a, b) => b.score - a.score);
    const meaning = nearest.filter((r) => r.score >= threshold);
    const words: Ranked = (byWords.get(q.id) ?? []).map((name, rank) => ({ name, score: rank + 1 }));
    const rrf = new Map<string, number>();
    meaning.forEach((r, rank) => rrf.set(r.name, (rrf.get(r.name) ?? 0) + 1 / (RRF_K + rank + 1)));
    words.forEach((r, rank) => rrf.set(r.name, (rrf.get(r.name) ?? 0) + 1 / (RRF_K + rank + 1)));
    const hybrid: Ranked = [...rrf].map(([name, score]) => ({ name, score })).sort((a, b) => b.score - a.score);
    count("meaning", q, meaning);
    count("words", q, words);
    count("hybrid", q, hybrid);
    const shown = meaning.length > 0 ? "" : `   (nearest ${nearest[0]!.name} ${nearest[0]!.score.toFixed(3)}: below the threshold, find_products would abstain)`;
    console.log(`${q.id}  "${q.question}"  expects ${q.expect}`);
    console.log(`  meaning  ${show(meaning, 3)}${shown}`);
    console.log(`  words    ${words.length ? words.slice(0, 3).map((r) => `${r.score}. ${r.name}`).join(" | ") : "(nothing)"}`);
    console.log(`  hybrid   ${show(hybrid, 4)}\n`);
  });

  const codes = questions.filter((q) => q.kind === "code").length;
  const meanings = questions.length - codes;
  console.log("First / in the top three:      code questions   meaning questions");
  for (const method of ["meaning", "words", "hybrid"] as const) {
    const t = tally[method];
    console.log(`  ${method.padEnd(8)}                     ${t.code[0]}/${codes}  ${t.code[1]}/${codes}        ${t.meaning[0]}/${meanings}  ${t.meaning[1]}/${meanings}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
