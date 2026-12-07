// Copies the demo company's sample sales into one real company, so the
// account you sign in with has sales to ask about.
//
//   npm run db:seed -- <your org id>           -> the dev branch (.env.step-06-dev)
//   npm run db:seed:step-06 -- <your org id>   -> the step-06 branch (.env.step-06)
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

// Parents before children, so every foreign key finds its row. $1 is the
// company to copy into, $2 the demo company.
const COPIES: [table: string, sql: string][] = [
  [
    "categories",
    `INSERT INTO public.categories (org_id, category_id, name)
     SELECT $1, category_id, name FROM public.categories WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
  [
    "products",
    `INSERT INTO public.products (org_id, product_id, category_id, name, list_price)
     SELECT $1, product_id, category_id, name, list_price FROM public.products WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
  [
    "customers",
    `INSERT INTO public.customers (org_id, customer_id, name, email, city)
     SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
  [
    "orders",
    `INSERT INTO public.orders (org_id, order_id, order_no, customer_id, order_date)
     SELECT $1, order_id, order_no, customer_id, order_date FROM public.orders WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
  [
    "order_items",
    `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, order_id, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
  // The flat sheet too, so compare_designs can compare the two designs for
  // your company.
  [
    "staging.flat_sales",
    `INSERT INTO staging.flat_sales
       (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
        product_name, category, unit_price, quantity)
     SELECT $1, row_no, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $2
     ON CONFLICT DO NOTHING`,
  ],
];

// Copies the demo rows into `orgId` and returns how many rows each table got.
// The caller runs it inside a transaction, so a failure copies nothing.
export async function seedCompany(db: Client, orgId: string): Promise<Record<string, number>> {
  if (!ORG_ID.test(orgId)) {
    throw new Error(`"${orgId}" doesn't look like an org ID: use only letters, digits, "-" and "_".`);
  }
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself: give your own company's org ID.");
  const copied: Record<string, number> = {};
  for (const [table, sql] of COPIES) {
    copied[table] = (await db.query(sql, [orgId, DEMO_ORG_ID])).rowCount ?? 0;
  }
  return copied;
}

// Run from the command line, not when imported (the tests import seedCompany).
if (import.meta.main) {
  const orgId = process.argv[2] ?? "";
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith("postgres")) {
    console.error("DATABASE_URL is not set. Put the owner's Neon connection string in .env.step-06-dev or .env.step-06.");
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
