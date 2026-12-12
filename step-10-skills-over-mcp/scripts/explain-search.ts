// How Postgres runs the two searches by meaning, with EXPLAIN (book lessons
// 19.13 and 19.14).
//
//   npm run db:explain -- <org id>                 the dev databases
//   npm run db:explain -- <org id> --force-index   pretend a scan is expensive
//
// It runs the EXACT queries of src/search.ts (search_sales_policy and the
// meaning half of find_products) as the connector role, the Worker's role, in
// a READ ONLY transaction with the company set, so the plan includes
// row-level security just as the deployed server's does. The question's
// vector is the company's own discount rule (line 5), so no model is called.
//
// Then it prints what the vectors take up: rows, bytes per vector, and the
// size of each table and index.
//
// --force-index turns sequential and bitmap scans off for this one
// transaction, so the planner has to show whether it CAN use the vector index. Without it you see what the planner WANTS at this size.
//
// Read-only. Needs the connector string `npm run db:connector` wrote into .env
// and the owner's string in .env.step-10-dev (for the sizes).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const STEP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// The searches as src/search.ts runs them. Keep these in step with it.
const POLICY_SEARCH = `SELECT p.document_id, d.title, p.line, p.content, 1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages p
       JOIN policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`;
const PRODUCT_SEARCH = `SELECT p.product_id, p.name, c.name AS category, p.list_price::text AS list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM products p
       JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`;

async function connect(url: string | undefined, what: string): Promise<Client> {
  if (!url?.startsWith("postgres")) throw new Error(`${what} is not set. Run npm run db:connector, and check .env.step-10-dev.`);
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  return client;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const orgId = args.find((a) => !a.startsWith("--")) ?? "";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(orgId)) throw new Error("Give a company's org ID: npm run db:explain -- <org id>");
  const force = args.includes("--force-index");
  process.loadEnvFile(path.join(STEP_DIR, ".env"));

  const connector = await connect(process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, "The dev connector string (.env)");
  try {
    await connector.query("BEGIN READ ONLY");
    await connector.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    // As src/search.ts does before each search.
    await connector.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
    if (force) {
      // Only for this transaction: makes a full scan look very expensive.
      await connector.query("SET LOCAL enable_seqscan = off");
      await connector.query("SET LOCAL enable_indexscan = on");
      await connector.query("SET LOCAL enable_bitmapscan = off");
    }
    const { rows } = await connector.query<{ embedding: string; model: string }>(
      "SELECT embedding::text AS embedding, embedding_model AS model FROM policy_passages WHERE org_id = $1 ORDER BY document_id = 'discounts' DESC, line LIMIT 1",
      [orgId],
    );
    if (!rows[0]) throw new Error(`Company ${orgId} has no policy passages here: load some with npm run embed first.`);
    const { embedding, model } = rows[0];

    for (const [name, sql, limit] of [
      ["search_sales_policy", POLICY_SEARCH, 3],
      ["find_products (by meaning)", PRODUCT_SEARCH, 5],
    ] as const) {
      const plan = await connector.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, SUMMARY ON) ${sql}`, [orgId, embedding, model, limit]);
      console.log(`\n=== ${name}${force ? " (full scans discouraged)" : ""} ===`);
      // The question vector is printed in full in the plan: shorten it.
      for (const r of plan.rows) console.log(r["QUERY PLAN"].replace(/'\[[^\]]{200,}\]'/g, "'[1024 numbers]'"));
    }
    await connector.query("COMMIT");
  } finally {
    await connector.end();
  }

  // What the vectors take up, read as the owner (who can see every company).
  process.loadEnvFile(path.join(STEP_DIR, ".env.step-10-dev"));
  const owner = await connect(process.env.DATABASE_URL, "DATABASE_URL (.env.step-10-dev)");
  try {
    await owner.query("BEGIN READ ONLY");
    const sizes = await owner.query(
      `SELECT 'policy_passages' AS "table", count(*)::int AS rows, round(avg(pg_column_size(embedding)))::int AS bytes_per_vector,
              pg_size_pretty(pg_table_size('policy_passages')) AS table_size, pg_size_pretty(pg_indexes_size('policy_passages')) AS indexes_size
         FROM policy_passages
       UNION ALL
       SELECT 'products', count(description_embedding)::int, round(avg(pg_column_size(description_embedding)))::int,
              pg_size_pretty(pg_table_size('products')), pg_size_pretty(pg_indexes_size('products'))
         FROM products`,
    );
    console.log("\n=== What the vectors take up (every company on this database) ===");
    console.table(sizes.rows);
    const indexes = await owner.query(
      `SELECT indexrelid::regclass::text AS index, pg_size_pretty(pg_relation_size(indexrelid)) AS size
         FROM pg_index WHERE indrelid IN ('policy_passages'::regclass, 'products'::regclass) ORDER BY 1`,
    );
    console.table(indexes.rows);
    await owner.query("COMMIT");
  } finally {
    await owner.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
