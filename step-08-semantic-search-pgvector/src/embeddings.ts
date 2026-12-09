// Embeddings: text in, 1,024 numbers per text out (book lessons 19.13, 19.14
// and field guide F4).
//
// Two embedders, chosen by the EMBEDDINGS variable:
//   "workers-ai"  bge-m3 on Workers AI, through the Worker's AI binding: the
//                 real model, for the deployed server and `npm run dev`.
//   "test"        test-lexicon-v1 (src/test-embedder.ts): no network, the same
//                 numbers every run, for the tests and CI.
//
// Why the question and the passages must use the SAME model: each model
// places meanings on its own map. Distances are only meaningful between two
// points on the same map: a question embedded by one model and a passage by
// another are two unrelated lists of numbers, and the "nearest" passage would
// be chance. So every stored vector carries its model's name, the search
// reads only rows of the current model, and a change of model means running
// `npm run embed` again for every company (lesson 19.16).
//
// No Worker-only imports here, so scripts/embed.ts on your machine uses the
// same checks.

import { TEST_MODEL, testEmbed } from "./test-embedder.ts";

export { TEST_MODEL };
export const WORKERS_AI_MODEL = "@cf/baai/bge-m3";
// bge-m3 makes 1,024 numbers, and the columns are vector(1024) to match.
export const DIMENSIONS = 1024;

export const EMBEDDERS = ["workers-ai", "test"] as const;
export type EmbedderName = (typeof EMBEDDERS)[number];
export const MODEL_OF: Record<EmbedderName, string> = { "workers-ai": WORKERS_AI_MODEL, test: TEST_MODEL };

// The lowest similarity (1 - cosine distance) a search accepts; below it,
// the tools abstain. Each model's numbers run differently, so each has its
// own; the test embedder's is 0.3.
//
// bge-m3 started at 0.5 (field guide F4) and was tuned with the question set
// (npm run eval:retrieval). At 0.5, "What time does the store open on
// Sundays?" pulled in a returns rule at 0.551 instead of abstaining. The
// weakest right answer scored 0.574 and the strongest off-topic match 0.551,
// so 0.56 gets all twelve right: 10 of 10 found, 2 of 2 abstained. The gap is
// narrow (twelve more questions in evals/threshold-probe.json put an
// off-topic one at 0.574 too), which is why search_sales_policy also tells
// the model to say so when the passages returned don't answer the question.
// Re-run the eval and re-tune whenever the policies, the questions or the
// model change.
export const THRESHOLD: Record<string, number> = { [WORKERS_AI_MODEL]: 0.56, [TEST_MODEL]: 0.3 };

// Texts per Workers AI call. A policy has a few dozen rules at most, so
// this keeps each call small without many round trips.
export const BATCH_SIZE = 50;

export class EmbeddingError extends Error {}

export interface Embeddings {
  model: string;
  vectors: number[][];
}

export function embedderName(value: unknown): EmbedderName {
  if (EMBEDDERS.includes(value as EmbedderName)) return value as EmbedderName;
  throw new EmbeddingError(`EMBEDDINGS must be one of ${EMBEDDERS.join(", ")}, not ${JSON.stringify(value)}.`);
}

// Fails loudly unless the output is exactly `count` vectors of exactly 1,024
// finite numbers. A wrong-sized vector stored quietly would make every later
// search wrong; better to stop here.
export function checkVectors(output: unknown, count: number): number[][] {
  const data = (output as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) throw new EmbeddingError("The embeddings model returned no data array.");
  if (data.length !== count) throw new EmbeddingError(`Asked for ${count} embeddings, got ${data.length}.`);
  data.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      const size = Array.isArray(vector) ? vector.length : typeof vector;
      throw new EmbeddingError(`Embedding ${i} has ${size} numbers, not ${DIMENSIONS}: is the model the one the columns were made for?`);
    }
    if (!vector.every((x) => typeof x === "number" && Number.isFinite(x))) throw new EmbeddingError(`Embedding ${i} has a value that isn't a number.`);
    if (vector.every((x) => x === 0)) throw new EmbeddingError(`Embedding ${i} is all zeros, which has no direction to compare.`);
  });
  return data as number[][];
}

// The test embedder, as the same shape the model returns.
export function embedForTests(texts: string[]): Embeddings {
  return { model: TEST_MODEL, vectors: checkVectors({ data: texts.map(testEmbed) }, texts.length) };
}

// One embedding per text, in order, with the model that made them.
export async function embed(env: { AI: Ai; EMBEDDINGS: string }, texts: string[]): Promise<Embeddings> {
  if (texts.length === 0) return { model: MODEL_OF[embedderName(env.EMBEDDINGS)], vectors: [] };
  if (embedderName(env.EMBEDDINGS) === "test") return embedForTests(texts);
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const output = await env.AI.run(WORKERS_AI_MODEL, { text: batch });
    vectors.push(...checkVectors(output, batch.length));
  }
  return { model: WORKERS_AI_MODEL, vectors };
}

// How a vector goes to Postgres: as text such as "[0.1,-0.2,...]", cast with
// $n::vector in the SQL.
export function vectorLiteral(vector: number[]): string {
  return JSON.stringify(vector);
}
