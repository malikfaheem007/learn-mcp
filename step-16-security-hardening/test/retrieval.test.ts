import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { embedForTests, TEST_MODEL, THRESHOLD } from "../src/embeddings";
import { replaceDocument, splitPolicy } from "../src/policies";
import baselineJson from "../evals/retrieval-baseline.json?raw";
import questionsJson from "../evals/retrieval.json?raw";
import { cosineSimilarity, drops, judge, parseQuestionSet, summarize, type Baseline, type Candidate, type Outcome } from "../evals/score";
import retailCredit from "../policies/retail/credit-terms.md?raw";
import retailDiscounts from "../policies/retail/discounts.md?raw";
import retailReturns from "../policies/retail/returns.md?raw";
import wholesaleCredit from "../policies/wholesale/credit-terms.md?raw";
import wholesaleDiscounts from "../policies/wholesale/discounts.md?raw";
import wholesaleReturns from "../policies/wholesale/returns.md?raw";
import { callTool, newIdentity, type Identity } from "./helpers";

// The retrieval question set in CI (book lesson 19.16): every question in
// evals/retrieval.json, asked through the real search_sales_policy tool (its
// SQL, row-level security and threshold), with the test embedder, so it
// needs no network. The build fails if found-in-the-top-three or correct
// abstentions drop below evals/retrieval-baseline.json.
//
// The test embedder is a word list, not a model, so its numbers are lower
// than bge-m3's (npm run eval:retrieval measures the real one). What this
// catches is a change to the splitter, the search or the threshold that makes
// retrieval worse.

const set = parseQuestionSet(questionsJson);
const baseline = JSON.parse(baselineJson) as Baseline;

// Each policy set belongs to a company of its own, as it would in real use.
const files: Record<string, [string, string][]> = {
  wholesale: [["credit-terms", wholesaleCredit], ["discounts", wholesaleDiscounts], ["returns", wholesaleReturns]],
  retail: [["credit-terms", retailCredit], ["discounts", retailDiscounts], ["returns", retailReturns]],
};
const companies: Record<string, Identity> = { wholesale: newIdentity("member"), retail: newIdentity("member") };

type Shown = { document_id: string; line: number; similarity: number };
const outcomes: Outcome[] = [];

beforeAll(async () => {
  for (const [name, docs] of Object.entries(files)) {
    const who = companies[name]!;
    for (const [id, text] of docs) {
      const doc = splitPolicy(id, text);
      await forTenant(who, (db) => replaceDocument(db, who.orgId, "test", doc, embedForTests(doc.passages.map((p) => p.content))), { write: true });
    }
  }
  for (const q of set.questions) {
    const result = await callTool(companies[q.policies]!, "search_sales_policy", { question: q.question });
    expect(result.isError, `${q.id}: ${JSON.stringify(result.content)}`).toBeFalsy();
    const shown = (result.structuredContent?.passages ?? []) as Shown[];
    outcomes.push(judge(q, shown, THRESHOLD[TEST_MODEL]!));
  }
});

describe("the retrieval question set (evals/retrieval.json), through search_sales_policy", () => {
  it("covers both policy sets, five answered questions and one off-topic each", () => {
    for (const name of Object.keys(files)) {
      const mine = set.questions.filter((q) => q.policies === name);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(1);
      expect(mine.filter((q) => q.expect !== "abstain")).toHaveLength(5);
    }
  });

  it("finds and abstains at least as well as the recorded minimums for the test embedder", () => {
    const score = summarize(outcomes);
    const misses = outcomes.filter((o) => !o.pass).map((o) => o.question.id);
    expect(drops(score, TEST_MODEL, baseline), `misses: ${misses.join(", ")}`).toEqual([]);
  });

  // npm run eval:retrieval ranks in memory; this proves it ranks as the
  // database does, so its numbers describe what the tool really returns.
  it("the database ranks the passages as the eval script does", () => {
    const passages = Object.entries(files).flatMap(([name, docs]) =>
      docs.flatMap(([id, text]) => splitPolicy(id, text).passages.map((p) => ({ set: name, document_id: id, line: p.line, content: p.content }))),
    );
    const vectors = embedForTests(passages.map((p) => p.content)).vectors;
    // Passages with equal scores may come back in either order, so this
    // compares each passage's own score, and the list of scores.
    const close = (a: number, b: number) => Math.abs(a - b) <= 0.002;
    for (const o of outcomes) {
      const [question] = embedForTests([o.question.question]).vectors;
      const scored = passages
        .filter((p) => p.set === o.question.policies)
        .map((p) => ({ ...p, similarity: cosineSimilarity(question!, vectors[passages.indexOf(p)]!) }));
      const expected: Candidate[] = [...scored]
        .sort((a, b) => b.similarity - a.similarity)
        .slice(0, set.top)
        .filter((p) => p.similarity >= THRESHOLD[TEST_MODEL]!);
      expect(o.shown, o.question.id).toHaveLength(expected.length);
      o.shown.forEach((c, i) => {
        const own = scored.find((p) => p.document_id === c.document_id && p.line === c.line);
        expect(own && close(own.similarity, c.similarity), `${o.question.id}: ${c.document_id}:${c.line}`).toBe(true);
        expect(close(c.similarity, expected[i]!.similarity), `${o.question.id}: rank ${i + 1}`).toBe(true);
      });
    }
  });
});
