// The test embedder, "test-lexicon-v1": NOT a model (book field guide F4).
//
// It turns text into 1,024 numbers without any network, so the unit tests
// and CI need no Cloudflare login and give the same numbers on every run:
//   1. Lower-case the text and split it into words.
//   2. Drop small words that carry no meaning ("the", "a", "can"...).
//   3. Map each word through a short fixed word list to one "concept", so a
//      few everyday words land where the policy's words do ("refund" and
//      "return", "PO" and "order").
//   4. Count each concept at its own position, and hash any other word to
//      one of the remaining positions.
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

// Each concept in the word list has a position of its own (0, 1, 2, ...),
// so no other word can ever land on "discount" or "return" by chance.
const CONCEPTS = [...new Set(Object.values(LEXICON))].sort();
const CONCEPT_POSITION = new Map(CONCEPTS.map((c, i) => [c, i]));

// FNV-1a, a small, well-known string hash, followed by MurmurHash3's final
// mix, which spreads short words evenly over the positions (FNV-1a alone
// put "karachi" and "transit" on the same one): the same word always gives
// the same number.
function fnv1a(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

// Any other word is hashed into the positions after the concepts, with a
// sign from a second hash ("feature hashing"): when two unrelated words do
// share a position, half the time they cancel instead of adding up, so a
// chance match stays well below the threshold.
function placeOf(token: string): { at: number; sign: number } {
  const known = CONCEPT_POSITION.get(token);
  if (known !== undefined) return { at: known, sign: 1 };
  return { at: CONCEPTS.length + (fnv1a(token) % (DIMENSIONS - CONCEPTS.length)), sign: fnv1a(`${token}#sign`) % 2 === 0 ? 1 : -1 };
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const concepts = words.filter((w) => !STOPWORDS.has(w)).map(concept);
  // A text of only small words still gets a direction (one no rule shares),
  // because a vector of zeros has no cosine distance to anything.
  for (const c of concepts.length > 0 ? concepts : ["<nothing>"]) {
    const { at, sign } = placeOf(c);
    vector[at]! += sign;
  }
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return vector.map((x) => x / length);
}
