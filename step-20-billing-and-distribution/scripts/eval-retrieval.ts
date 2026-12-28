// The retrieval question set, measured (book lesson 19.16).
//
//   npm run eval:retrieval                        bge-m3 on Workers AI: the real measure
//   npm run eval:retrieval -- --embedder test     the test embedder: no network, no token (CI)
//   add --check      to fail (exit 1) if either number is below evals/retrieval-baseline.json
//   add --threshold 0.6   to try a threshold without changing src/embeddings.ts
//   add --questions <file>  to try other questions (same format) without changing the fixed set
//
// For every question in evals/retrieval.json it embeds the question and the
// policy files in policies/<set>/ with ONE model, takes the three nearest
// passages by cosine similarity, applies the model's threshold, and judges
// the result with evals/score.ts: the expected document and line must be
// shown, or nothing may be shown for an off-topic question.
//
// Why in memory and not through the database: this measures the model, the
// splitter and the threshold, and touches no database at all, so it runs
// anywhere, CI included, with nothing to clean up. The same question set
// also runs through the real search_sales_policy tool, its SQL and
// row-level security, in test/retrieval.test.ts (npm test).
//
// It prints a threshold sweep too: how both numbers move as the threshold
// moves, which is how the threshold in src/embeddings.ts was chosen.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { embedderName, MODEL_OF, THRESHOLD } from "../src/embeddings.ts";
import type { PolicyDocument } from "../src/policies.ts";
import {
  citationOf,
  cosineSimilarity as similarity,
  drops,
  isAbstain,
  judge,
  parseQuestionSet,
  summarize,
  type Baseline,
  type Candidate,
  type Outcome,
} from "../evals/score.ts";
import { embedderFor, readPolicySet } from "./embed.ts";

const EVALS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "evals");

const pct = (x: number, of: number) => `${x} of ${of}`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const embedder = embedderName(value("--embedder") ?? "workers-ai");
  const model = MODEL_OF[embedder];
  const thresholdArg = value("--threshold");
  const threshold = thresholdArg === undefined ? THRESHOLD[model]! : Number(thresholdArg);
  if (!(threshold > 0 && threshold < 1)) throw new Error("--threshold must be a number between 0 and 1, such as 0.6.");

  const questionsFile = value("--questions") ?? path.join(EVALS_DIR, "retrieval.json");
  if (questionsFile !== path.join(EVALS_DIR, "retrieval.json") && args.includes("--check")) throw new Error("--check measures the fixed set in evals/retrieval.json: leave out --questions.");
  const set = parseQuestionSet(readFileSync(questionsFile, "utf8"));
  const baseline = JSON.parse(readFileSync(path.join(EVALS_DIR, "retrieval-baseline.json"), "utf8")) as Baseline;

  // Every passage of every policy set the questions use, then every question:
  // one model, in one go.
  const sets = [...new Set(set.questions.map((q) => q.policies))].sort();
  const docs = new Map<string, PolicyDocument[]>(sets.map((s) => [s, readPolicySet(s)]));
  const passages = sets.flatMap((s) => docs.get(s)!.flatMap((d) => d.passages.map((p) => ({ set: s, document_id: d.documentId, line: p.line, content: p.content }))));
  const embedded = await embedderFor(embedder)([...passages.map((p) => p.content), ...set.questions.map((q) => q.question)]);
  if (embedded.model !== model) throw new Error(`Expected vectors from ${model}, got ${embedded.model}.`);
  const passageVectors = embedded.vectors.slice(0, passages.length);
  const questionVectors = embedded.vectors.slice(passages.length);

  // The nearest passages of the question's own policy set, as the search
  // finds them within one company.
  const candidatesFor = (i: number): Candidate[] =>
    passages
      .map((p, j) => ({ ...p, similarity: similarity(questionVectors[i]!, passageVectors[j]!) }))
      .filter((p) => p.set === set.questions[i]!.policies)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, set.top)
      .map(({ document_id, line, similarity }) => ({ document_id, line, similarity }));
  const candidates = set.questions.map((_, i) => candidatesFor(i));
  const outcomesAt = (t: number): Outcome[] => set.questions.map((q, i) => judge(q, candidates[i]!, t));

  const outcomes = outcomesAt(threshold);
  console.log(`Retrieval eval: ${set.questions.length} questions, model ${model}, threshold ${threshold}, top ${set.top}.\n`);
  for (const o of outcomes) {
    const near = o.candidates.map((c) => `${c.document_id}:${c.line} ${c.similarity.toFixed(3)}`).join("   ");
    console.log(`  ${o.pass ? "PASS" : "MISS"}  ${o.question.id.padEnd(34)} expects ${citationOf(o.question.expect).padEnd(22)} nearest: ${near}`);
  }
  const score = summarize(outcomes);
  console.log(`\nFound in the top three:  ${pct(score.found, score.answerable)}`);
  console.log(`Correct abstentions:     ${pct(score.abstained, score.offTopic)}`);

  // The gap the threshold has to sit in: the weakest expected passage that
  // made the top three, and the strongest passage an off-topic question pulled in.
  const expectedSims = set.questions
    .map((q, i) => (isAbstain(q) ? undefined : candidates[i]!.find((c) => typeof q.expect === "object" && c.document_id === q.expect.document && c.line === q.expect.line)))
    .filter((c): c is Candidate => c !== undefined)
    .map((c) => c.similarity);
  const offTopicBest = set.questions.filter(isAbstain).map((q) => candidates[set.questions.indexOf(q)]![0]?.similarity ?? 0);
  const lowestRight = Math.min(...expectedSims);
  const highestWrong = Math.max(...offTopicBest);
  console.log(`\nThe weakest expected passage scored ${lowestRight.toFixed(3)}; the strongest off-topic match scored ${highestWrong.toFixed(3)}.`);
  if (lowestRight > highestWrong) {
    console.log(`Any threshold above ${highestWrong.toFixed(3)} and at or below ${lowestRight.toFixed(3)} gets both right; the middle is ${((lowestRight + highestWrong) / 2).toFixed(2)}.`);
  } else {
    console.log("No threshold gets both right: an off-topic question scores as high as a real answer. Look at those questions and passages.");
  }

  console.log("\nThreshold sweep (found, abstained):");
  for (let t = 0.3; t <= 0.851; t += 0.05) {
    const s = summarize(outcomesAt(Math.round(t * 100) / 100));
    console.log(`  ${t.toFixed(2)}  ${pct(s.found, s.answerable).padEnd(9)} ${pct(s.abstained, s.offTopic)}`);
  }

  if (args.includes("--check")) {
    if (thresholdArg !== undefined) throw new Error("--check measures the threshold in src/embeddings.ts: leave out --threshold.");
    const problems = drops(score, model, baseline);
    if (problems.length > 0) {
      console.error(`\nRetrieval got worse for ${model}:\n  ${problems.join("\n  ")}`);
      process.exitCode = 1;
    } else {
      console.log(`\nAt or above the recorded minimums for ${model}: found ${baseline[model]!.found}, abstained ${baseline[model]!.abstained}.`);
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
