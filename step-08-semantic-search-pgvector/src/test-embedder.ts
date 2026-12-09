// The test embedder, "test-lexicon-v1": NOT a model (book field guide F4).
//
// It turns text into 1,024 numbers without any network, so the unit tests
// and CI need no Cloudflare login and give the same numbers on every run:
//   1. Lower-case the text and split it into words.
//   2. Drop small words that carry no meaning ("the", "a", "can"...).
//   3. Map each word through a short fixed word list to one "concept", so a
//      few everyday words land where the policy's words do ("refund" and
//      "return", "PO" and "order").
//   4. Hash each concept to one of the 1,024 positions and count it there.
//   5. Scale the list to length 1, so cosine distance compares direction only.
//
// What it proves: the wiring around search (the company, the citations, the
// threshold, abstaining). What it doesn't: how good a real model is. Only a
// run with bge-m3 measures that (npm run eval:retrieval, prompt 7).
//
// Pure TypeScript with no imports, so the Worker, the tests and the scripts
// on your machine all use exactly this code.

export const TEST_MODEL = "test-lexicon-v1";
const DIMENSIONS = 1024;

// Words too common to say anything about a rule or a question.
const STOPWORDS = new Set(
  ("a an the and or but if of to in on at by for from with without into is are was were be been being it its this that these those " +
    "i we you they he she our your their my me us them can could may might must should will would shall do does did not no " +
    "what which who whom how when where why there here than then so as about any all each every some such per " +
    "get gets give gives have has had much many")
    .split(" "),
);

// Each word on the left counts as the concept on the right. Kept short on
// purpose: it is a stand-in for what a real model learns, not a thesaurus.
const LEXICON: Record<string, string> = {
  // discounts
  discount: "discount", off: "discount", markdown: "discount", rebate: "discount", reduction: "discount",
  cheaper: "discount", concession: "discount", deal: "discount",
  // returns
  return: "return", refund: "return", exchange: "return", reimburse: "return", send: "return", back: "return",
  // credit terms and paying
  credit: "credit", terms: "credit", invoice: "credit", owe: "credit", outstanding: "credit",
  pay: "payment", payment: "payment", paid: "payment", due: "payment", overdue: "late", late: "late",
  // who and what
  new: "new", first: "new", customer: "customer", client: "customer", shop: "customer", buyer: "customer", account: "customer",
  order: "order", po: "order", purchase: "order",
  // condition of goods
  damaged: "damaged", broken: "damaged", defective: "damaged", faulty: "damaged",
  opened: "opened", unsealed: "opened", used: "opened",
  // approvals and limits
  approve: "approval", approval: "approval", manager: "approval", permission: "approval",
  limit: "limit", maximum: "limit", max: "limit", most: "limit", cap: "limit", upto: "limit",
  day: "day", week: "day",
};

// A few simple endings count as the word itself: "returns", "returned" and
// "returning" are all "return".
function concept(word: string): string {
  if (LEXICON[word]) return LEXICON[word];
  for (const ending of ["ing", "ed", "es", "s"]) {
    const stem = word.slice(0, -ending.length);
    if (word.length > ending.length + 2 && word.endsWith(ending) && LEXICON[stem]) return LEXICON[stem]!;
  }
  return word;
}

// FNV-1a, a small, well-known string hash: the same word always lands on
// the same position.
function position(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % DIMENSIONS;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const concepts = words.filter((w) => !STOPWORDS.has(w)).map(concept);
  // A text of only small words still gets a direction (one no rule shares),
  // because a vector of zeros has no cosine distance to anything.
  for (const c of concepts.length > 0 ? concepts : ["<nothing>"]) vector[position(c)]! += 1;
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return vector.map((x) => x / length);
}
