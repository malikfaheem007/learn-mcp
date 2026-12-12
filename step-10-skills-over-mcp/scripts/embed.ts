// Loads one company's sales policies and embeds them, with its products'
// descriptions, so the search tools can find them by meaning.
//
//   npm run embed -- <org id> --policies wholesale           -> the dev databases (.env.step-10-dev)
//   npm run embed:step-10 -- <org id> --policies retail      -> the step-10 ones (.env.step-10)
//   add --embedder test to use the test embedder instead of bge-m3 (no network)
//
// What it does, for that one company:
//   1. Finds the company's database in the shared tenants table, as the
//      tenant router does, so a dedicated company's passages go into its own
//      project and nowhere else.
//   2. Splits each file in policies/<set>/ into one passage per numbered rule,
//      with its line number (src/policies.ts, the same code the
//      add_policy_document tool uses).
//   3. Embeds every rule and every product description with one model.
//   4. In ONE transaction, with the company set: replaces each document and
//      its passages, and stores each product's description embedding. If
//      anything fails, nothing changes.
//
// Run it again whenever a policy file changes or the model changes: an
// embedding is only comparable with others from the same model.
//
// bge-m3 runs on Workers AI. From your machine (not the Worker) that is a
// REST call with an API token, read from the git-ignored .env.workers-ai:
//   CLOUDFLARE_ACCOUNT_ID=<your account ID>
//   WORKERS_AI_API_TOKEN=<a token with the Workers AI permission>
// Deliberately NOT named CLOUDFLARE_API_TOKEN: Wrangler picks that name up
// and would use this narrow token for deploys too. Nothing here prints it.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  BATCH_SIZE,
  checkVectors,
  embedderName,
  embedForTests,
  vectorLiteral,
  WORKERS_AI_MODEL,
  type EmbedderName,
  type Embeddings,
} from "../src/embeddings.ts";
import { replaceDocument, splitPolicy, type PolicyDocument } from "../src/policies.ts";

const ORG_ID = /^[A-Za-z0-9_-]{1,100}$/;
const STEP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export const POLICIES_DIR = path.join(STEP_DIR, "policies");
// Who a document's version was loaded by, in policy_documents.updated_by.
export const LOADED_BY = "npm-run-embed";

export type EmbedTexts = (texts: string[]) => Promise<Embeddings>;

// The policy sets in policies/: one folder per set, such as wholesale.
export function policySets(): string[] {
  return readdirSync(POLICIES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

// Every document of one set, split into passages. The file name is the
// document's ID (discounts.md -> discounts).
export function readPolicySet(set: string): PolicyDocument[] {
  if (!policySets().includes(set)) throw new Error(`No policy set "${set}". The sets are: ${policySets().join(", ")}.`);
  const dir = path.join(POLICIES_DIR, set);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => splitPolicy(f.slice(0, -3), readFileSync(path.join(dir, f), "utf8")));
}

// bge-m3 through the Workers AI REST API, from this machine.
export function workersAiFromMachine(): EmbedTexts {
  if (existsSync(path.join(STEP_DIR, ".env.workers-ai"))) process.loadEnvFile(path.join(STEP_DIR, ".env.workers-ai"));
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const token = process.env.WORKERS_AI_API_TOKEN ?? "";
  if (!/^[0-9a-f]{32}$/.test(accountId) || token.length < 20) {
    throw new Error("Put CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN in the git-ignored .env.workers-ai (see .env.example), or use --embedder test.");
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${WORKERS_AI_MODEL}`;
  return async (texts) => {
    const vectors: number[][] = [];
    for (let start = 0; start < texts.length; start += BATCH_SIZE) {
      const batch = texts.slice(start, start + BATCH_SIZE);
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: batch }),
      });
      const body = (await response.json().catch(() => ({}))) as { result?: unknown; errors?: { message?: string }[] };
      if (!response.ok) {
        const reason = body.errors?.map((e) => e.message).join("; ") || response.statusText;
        throw new Error(`Workers AI refused the call (${response.status}): ${reason}. Check the token's Workers AI permission and the account ID.`);
      }
      vectors.push(...checkVectors(body.result, batch.length));
    }
    return { model: WORKERS_AI_MODEL, vectors };
  };
}

export function embedderFor(name: EmbedderName): EmbedTexts {
  return name === "test" ? async (texts) => embedForTests(texts) : workersAiFromMachine();
}

// Which database holds the company: the one its tenants row names, read from
// the shared database exactly as the tenant router does. The URL comes from
// the env file: DATABASE_URL, or TENANT_DATABASE_URL_<NAME> for a dedicated
// company. Never a guess: a missing URL stops the script.
export async function databaseOf(sharedUrl: string, orgId: string, env: NodeJS.ProcessEnv = process.env): Promise<{ name: string; url: string }> {
  const shared = new Client({ connectionString: sharedUrl });
  shared.on("error", (error) => console.error("Postgres connection error:", error.message));
  await shared.connect();
  try {
    await shared.query("BEGIN READ ONLY");
    await shared.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await shared.query<{ database_binding: string | null }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]);
    await shared.query("COMMIT");
    const binding = rows[0]?.database_binding;
    if (!binding) return { name: "shared", url: sharedUrl };
    const variable = `TENANT_DATABASE_URL_${binding.replace(/^HYPERDRIVE_/, "")}`;
    const url = env[variable];
    if (!url?.startsWith("postgres")) throw new Error(`The company is on ${binding}, but ${variable} is not set in the env file.`);
    return { name: binding, url };
  } finally {
    await shared.end();
  }
}

export interface Loaded {
  documents: { documentId: string; title: string; passages: number }[];
  products: number;
  model: string;
}

// The work itself, on a connection to the company's database. Embeds first
// (a network call, outside any transaction), then writes everything in one
// transaction with the company set.
export async function loadPolicies(db: Client, orgId: string, docs: PolicyDocument[], embedTexts: EmbedTexts): Promise<Loaded> {
  await db.query("BEGIN READ ONLY");
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows: products } = await db.query<{ product_id: string; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  await db.query("COMMIT");

  const texts = [...docs.flatMap((d) => d.passages.map((p) => p.content)), ...products.map((p) => p.description)];
  const embeddings = await embedTexts(texts);
  let next = 0;
  const take = (n: number): Embeddings => ({ model: embeddings.model, vectors: embeddings.vectors.slice(next, (next += n)) });

  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const doc of docs) await replaceDocument(db, orgId, LOADED_BY, doc, take(doc.passages.length));
    const described = take(products.length);
    await db.query(
      `UPDATE products AS p SET description_embedding = d.embedding::vector, description_model = $4
         FROM unnest($2::bigint[], $3::text[]) AS d (product_id, embedding)
        WHERE p.org_id = $1 AND p.product_id = d.product_id`,
      [orgId, products.map((p) => p.product_id), described.vectors.map(vectorLiteral), embeddings.model],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
  return {
    documents: docs.map((d) => ({ documentId: d.documentId, title: d.title, passages: d.passages.length })),
    products: products.length,
    model: embeddings.model,
  };
}

// Run from the command line, not when imported (the eval script and tests
// import the functions above).
if (import.meta.main) {
  const args = process.argv.slice(2);
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const orgId = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "";
  const set = value("--policies") ?? "";
  try {
    if (!ORG_ID.test(orgId)) throw new Error("Give your company's org ID: npm run embed -- <org id> --policies <set>");
    if (!set) throw new Error(`Name the policy set with --policies: ${policySets().join(" or ")}.`);
    const embedder = embedderName(value("--embedder") ?? "workers-ai");
    const sharedUrl = process.env.DATABASE_URL ?? "";
    if (!sharedUrl.startsWith("postgres")) throw new Error("DATABASE_URL is not set: see .env.step-10-dev or .env.step-10.");

    const docs = readPolicySet(set);
    const database = await databaseOf(sharedUrl, orgId);
    console.log(`Embedding the "${set}" policies for company ${orgId} on ${database.name} (${new URL(database.url).host}), with ${embedder}.`);
    const db = new Client({ connectionString: database.url });
    db.on("error", (error) => console.error("Postgres connection error:", error.message));
    await db.connect();
    try {
      const loaded = await loadPolicies(db, orgId, docs, embedderFor(embedder));
      for (const d of loaded.documents) console.log(`  ${d.documentId.padEnd(14)} ${d.passages} passages   "${d.title}"`);
      console.log(`  products       ${loaded.products} descriptions embedded`);
      if (loaded.products === 0) console.log("  (No products with a description: seed the company first with npm run db:seed.)");
      console.log(`Model: ${loaded.model}.`);
    } finally {
      await db.end();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
