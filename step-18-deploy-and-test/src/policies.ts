// Policy documents: how one becomes passages, and how a company's version of
// one is stored (book lessons 19.13 and 19.15).
//
// One passage per rule. A policy is a short Markdown file:
//
//   # Discount rules                         <- line 1: the title
//                                            <- line 2
//   Owner: sales manager.                    <- line 3: not a rule, not stored
//                                            <- line 4
//   1. A new customer may get at most ...    <- line 5: a passage
//   2. ...                                   <- line 6: a passage
//
// Each numbered line is one passage, stored with the line it is on, counted
// from the file's first line, so a citation such as "Discount rules, line 5"
// leads a person straight to the rule in the file.
//
// Used by `npm run embed` (scripts/embed.ts) and the add_policy_document
// tool, so a rule gets the same line number whichever way it was loaded.
// No Worker-only imports, so the script on your machine can use it.

// Only src/db.ts imports the driver (ARCHITECTURE.md, rule 2): the Db type
// is its client, and the import is erased when compiled, so the scripts that
// run this file in Node never load the Worker's database module.
import type { Db } from "./db.ts";
import { vectorLiteral, type Embeddings } from "./embeddings.ts";

export const MAX_DOCUMENT_CHARS = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_CHARS = 1_000;
export const DOCUMENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface Passage {
  line: number;
  content: string;
}

export interface PolicyDocument {
  documentId: string;
  title: string;
  passages: Passage[];
}

// A document the splitter can't use. The message is written for the person
// (or the model) who sent it, and says how to fix it.
export class PolicyInputError extends Error {}

const TITLE = /^#\s+(.+?)\s*$/;
const RULE = /^\s*\d{1,3}[.)]\s+(.+?)\s*$/;

export function splitPolicy(documentId: string, text: string, title?: string): PolicyDocument {
  if (!DOCUMENT_ID.test(documentId)) {
    throw new PolicyInputError("document_id must be 1 to 40 lower-case letters, digits or dashes, starting with a letter or digit, such as discounts.");
  }
  if (text.length > MAX_DOCUMENT_CHARS) {
    throw new PolicyInputError(`The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARS}. Split it into smaller documents.`);
  }
  const lines = text.split(/\r?\n/);
  const heading = lines.map((l) => TITLE.exec(l)?.[1]).find((t) => t !== undefined);
  const passages: Passage[] = [];
  lines.forEach((l, i) => {
    const rule = RULE.exec(l)?.[1];
    if (rule) passages.push({ line: i + 1, content: rule });
  });
  const finalTitle = (title ?? heading ?? "").trim();
  if (!finalTitle || finalTitle.length > 100) throw new PolicyInputError("The document needs a title of 1 to 100 characters (a first line such as \"# Discount rules\").");
  if (passages.length === 0) throw new PolicyInputError("No rules found: write each rule on its own numbered line, such as \"1. A new customer may get at most 10% off.\"");
  if (passages.length > MAX_RULES) throw new PolicyInputError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  const long = passages.find((p) => p.content.length > MAX_RULE_CHARS);
  if (long) throw new PolicyInputError(`The rule on line ${long.line} is longer than ${MAX_RULE_CHARS} characters. Split it into shorter rules.`);
  return { documentId, title: finalTitle, passages };
}

// How many rules the company's current version of a document has (0 if it
// has none), so add_policy_document can ask before replacing it (step 16).
// Runs inside the caller's transaction with the company set.
export async function storedRules(db: Db, orgId: string, documentId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  return rows[0]?.n ?? 0;
}

// Stores a company's version of a document, replacing the previous one: the
// document row, then its passages, deleted and inserted again. Runs inside
// the caller's transaction with the company set (forTenant in the Worker, or
// the owner's transaction in scripts/embed.ts), so it all lands or none does.
// Returns how many passages the previous version had (0 for a new document).
export async function replaceDocument(
  db: Db,
  orgId: string,
  updatedBy: string,
  doc: PolicyDocument,
  embeddings: Embeddings,
): Promise<{ previousPassages: number }> {
  if (embeddings.vectors.length !== doc.passages.length) throw new Error("one embedding per passage");
  await db.query(
    `INSERT INTO policy_documents (org_id, document_id, title, updated_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [orgId, doc.documentId, doc.title, updatedBy],
  );
  const removed = await db.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, p.line, p.content, p.embedding::vector, $6
       FROM unnest($3::int[], $4::text[], $5::text[]) AS p (line, content, embedding)`,
    [orgId, doc.documentId, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), embeddings.vectors.map(vectorLiteral), embeddings.model],
  );
  return { previousPassages: removed.rowCount ?? 0 };
}
