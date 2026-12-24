// Copies the demo company's sample sales into one real company, so the
// account you sign in with has sales to ask about.
//
//   npm run db:seed -- <your org id>           -> the dev branch (.env.step-18-dev)
//   npm run db:seed:production -- <your org id>   -> the step-18 branch (.env.step-18)
//   npm run db:seed:production -- <org id> --database RETAIL
//                                               -> a dedicated company's own database
//                                                  (TENANT_DATABASE_URL_RETAIL)
//
// Your org ID is your company's ID in the sign-in database (D1). See NOTES.md,
// "Seeding my company", for the one command that looks it up.
//
// It copies rows with the same IDs: the keys are (org_id, id), so the same
// number in two companies is two different rows. Running it twice copies
// nothing the second time (ON CONFLICT DO NOTHING). It is meant for a company
// with no sales of its own yet.

import { Client } from "pg";

export const DEMO_ORG_ID = "demo";

// Better Auth's IDs are letters, digits, "-" and "_". Checking the shape
// stops a typo (or a pasted connection string) from becoming a company.
const ORG_ID = /^[A-Za-z0-9_-]{1,100}$/;

// Parents before children, so every foreign key finds its row. For each
// table: the columns to copy (org_id is replaced by the new company).
// The flat sheet is copied too, so compare_designs can compare the two
// designs for your company. Table and column names are fixed here, never
// input.
const COPIES: [table: string, columns: string][] = [
  ["public.categories", "category_id, name"],
  // The description, not its embedding: `npm run embed` embeds each
  // company's products with the current model.
  ["public.products", "product_id, category_id, name, list_price, description"],
  ["public.customers", "customer_id, name, email, city"],
  ["public.orders", "order_id, order_no, customer_id, order_date"],
  ["public.order_items", "order_id, product_id, quantity, unit_price"],
  [
    "staging.flat_sales",
    "row_no, order_no, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity",
  ],
];

// The company this transaction acts as, exactly as forTenant sets it in the
// Worker: local to the transaction, and passed as a parameter.
const setCompany = (db: Client, orgId: string) => db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

// Copies the demo rows into `orgId` and returns how many rows each table got.
// The caller runs it inside a transaction (BEGIN ... COMMIT), so a failure
// copies nothing and the company settings end with it.
//
// Row-level security (migration 0006) lets a transaction see and write only
// the company set for it, so one INSERT ... SELECT can't read the demo
// company and write another. Instead, for each table: act as the demo company
// and read its rows as JSON, then act as the new company and insert them.
// (On Neon the owner has BYPASSRLS and would see both anyway; setting the
// company keeps this correct for an owner without it.)
export async function seedCompany(db: Client, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) {
    throw new Error(`"${orgId}" doesn't look like an org ID: use only letters, digits, "-" and "_".`);
  }
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself: give your own company's org ID.");
  const copied: Record<string, number> = {};
  for (const [table, columns] of COPIES) {
    await setCompany(db, DEMO_ORG_ID);
    const read = await db.query<{ rows: unknown }>(
      `SELECT coalesce(json_agg(t), '[]'::json) AS rows FROM ${table} t WHERE org_id = $1`,
      [DEMO_ORG_ID],
    );
    await setCompany(db, orgId);
    // json_populate_recordset turns the JSON back into rows of the table's
    // own type, so every value keeps its column's type.
    const written = await db.query(
      `INSERT INTO ${table} (org_id, ${columns})
       SELECT $1, ${columns} FROM json_populate_recordset(NULL::${table}, $2::json)
       ON CONFLICT DO NOTHING`,
      [orgId, JSON.stringify(read.rows[0]?.rows ?? [])],
    );
    copied[table.replace(/^public\./, "")] = written.rowCount ?? 0;
  }
  return copied;
}

// Run from the command line, not when imported (the tests import seedCompany).
if (import.meta.main) {
  const args = process.argv.slice(2);
  // --database <NAME> seeds a dedicated company in its own database, the one
  // its tenants row names (HYPERDRIVE_<NAME>). Without it: the shared one.
  const flag = args.indexOf("--database");
  const name = flag === -1 ? undefined : (args[flag + 1] ?? "").toUpperCase();
  if (name !== undefined && !/^[A-Z0-9_]{1,40}$/.test(name)) {
    console.error("Give the database's name after --database, for example: --database RETAIL");
    process.exit(1);
  }
  const orgId = args.find((arg, i) => !arg.startsWith("--") && (flag === -1 || i !== flag + 1)) ?? "";
  const variable = name ? `TENANT_DATABASE_URL_${name}` : "DATABASE_URL";
  const url = process.env[variable];
  if (!url || !url.startsWith("postgres")) {
    console.error(`${variable} is not set. Put the owner's Neon connection string in .env.step-18-dev or .env.step-18.`);
    process.exit(1);
  }
  if (!orgId) {
    console.error("Give your company's org ID: npm run db:seed -- <org id>");
    process.exit(1);
  }
  console.log(`Seeding company ${orgId} on ${new URL(url).host}${new URL(url).pathname}`);
  const client = new Client({ connectionString: url });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("BEGIN");
    const copied = await seedCompany(client, orgId);
    await client.query("COMMIT");
    for (const [table, rows] of Object.entries(copied)) console.log(`  ${table.padEnd(20)} ${rows} rows copied`);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
