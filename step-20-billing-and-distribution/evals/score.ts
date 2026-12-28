// How the retrieval question set is scored (book lesson 19.16). Pure
// TypeScript with no imports, so the eval script on your machine
// (scripts/eval-retrieval.ts) and the test that runs it in CI
// (test/retrieval.test.ts) count in exactly the same way.
//
// Two numbers, and both must hold:
//   found      answered questions whose expected document and line came back
//              in the top three AND at or above the threshold, so the tool
//              would actually have shown it to the model;
//   abstained  off-topic questions where nothing reached the threshold, so
//              the tool said "the policies don't cover this".
// Raising the threshold buys abstentions with found questions, and lowering
// it does the reverse: reporting only one of the two hides the trade.

export type Expected = { document: string; line: number } | "abstain";

export interface EvalQuestion {
  id: string;
  policies: string;
  question: string;
  expect: Expected;
}

export interface QuestionSet {
  top: number;
  questions: EvalQuestion[];
}

// One passage a search returned (or would have returned without a threshold).
export interface Candidate {
  document_id: string;
  line: number;
  similarity: number;
}

export interface Outcome {
  question: EvalQuestion;
  // The nearest passages, before the threshold.
  candidates: Candidate[];
  // What the tool shows: the candidates at or above the threshold.
  shown: Candidate[];
  pass: boolean;
}

export interface Score {
  found: number;
  answerable: number;
  abstained: number;
  offTopic: number;
}

// Each model's own minimums, as recorded in evals/retrieval-baseline.json.
export type Baseline = Record<string, { found: number; abstained: number }>;

// Cosine similarity, as pgvector computes it: 1 - (a <=> b). Rounded to
// three decimals, as src/search.ts rounds before applying the threshold.
export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return Math.round((dot / Math.sqrt(aa * bb)) * 1000) / 1000;
}

export const isAbstain = (q: EvalQuestion) => q.expect === "abstain";

export function citationOf(e: Expected): string {
  return e === "abstain" ? "abstain" : `${e.document}, line ${e.line}`;
}

// Checks the file's shape, so a typo in retrieval.json fails loudly instead
// of quietly counting as a miss.
export function parseQuestionSet(json: string): QuestionSet {
  const data = JSON.parse(json) as Partial<QuestionSet>;
  if (!Number.isInteger(data.top) || !Array.isArray(data.questions) || data.questions.length === 0) {
    throw new Error("evals/retrieval.json needs a whole-number top and a non-empty questions list.");
  }
  const ids = new Set<string>();
  for (const q of data.questions) {
    const okExpect =
      q.expect === "abstain" ||
      (typeof q.expect === "object" && typeof q.expect?.document === "string" && Number.isInteger(q.expect?.line));
    if (!q.id || ids.has(q.id) || !q.policies || !q.question || !okExpect) {
      throw new Error(`Question ${JSON.stringify(q.id)} in evals/retrieval.json needs a unique id, policies, a question and expect.`);
    }
    ids.add(q.id);
  }
  return data as QuestionSet;
}

// Judges one question from what the search returned. `candidates` are the
// nearest passages (at most `top`), nearest first.
export function judge(question: EvalQuestion, candidates: Candidate[], threshold: number): Outcome {
  const shown = candidates.filter((c) => c.similarity >= threshold);
  const expected = question.expect;
  const pass =
    expected === "abstain"
      ? shown.length === 0
      : shown.some((c) => c.document_id === expected.document && c.line === expected.line);
  return { question, candidates, shown, pass };
}

export function summarize(outcomes: Outcome[]): Score {
  const answered = outcomes.filter((o) => !isAbstain(o.question));
  const offTopic = outcomes.filter((o) => isAbstain(o.question));
  return {
    found: answered.filter((o) => o.pass).length,
    answerable: answered.length,
    abstained: offTopic.filter((o) => o.pass).length,
    offTopic: offTopic.length,
  };
}

// What got worse than the model's recorded minimums. Empty means it held.
export function drops(score: Score, model: string, baseline: Baseline): string[] {
  const floor = baseline[model];
  if (!floor) return [`evals/retrieval-baseline.json has no minimums for ${model}: run the eval and record them.`];
  const problems: string[] = [];
  if (score.found < floor.found) problems.push(`found in the top three: ${score.found} of ${score.answerable}, below the ${floor.found} recorded`);
  if (score.abstained < floor.abstained) problems.push(`correct abstentions: ${score.abstained} of ${score.offTopic}, below the ${floor.abstained} recorded`);
  return problems;
}
