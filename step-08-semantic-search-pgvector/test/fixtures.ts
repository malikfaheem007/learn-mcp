import type { Client } from "pg";
import { seedCompany } from "../scripts/seed-my-company";
import { withOwner } from "./owner-db";

// Two companies for the isolation checks (test/data-matrix.test.ts,
// test/query-check.test.ts and test/tenancy/):
//   a  a copy of the demo company (60 orders, SO-1001 to SO-1060)
//   b  a small company that reuses a's IDs (customer 1, product 1, order 1,
//      even order number SO-1001) and has IDs a lacks (77). Every one of its
//      names contains "Zebra", which a's data never does, so a leak shows up
//      as that one word.
export const LEAK = /Zebra/;
// B's settings have no names to leak, so their values are ones A never has:
// ZAR, month 2, 98765.43. Finding them in A's answer is a leak too.
export const B_SETTINGS = /ZAR|98765/;

// A stand-in embedding for fixtures: 1,024 numbers, all zero but one. Two
// passages with different `axis` values are as far apart as vectors get.
// (The search tests use the test embedder instead; these rows only have to
// exist, so every policy table has rows of both companies to leak.)
export function axisVector(axis: number): string {
  return JSON.stringify(Array.from({ length: 1024 }, (_, i) => (i === axis ? 1 : 0)));
}

// One policy document with one passage, for company `org` (inside the
// caller's transaction, with that company set).
async function seedPolicy(db: Client, org: string, title: string, rule: string, axis: number): Promise<void> {
  await db.query(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', $2, 'fixture')`, [org, title]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     VALUES ($1, 'discounts', 3, $2, $3::vector, 'fixture')`,
    [org, rule, axisVector(axis)],
  );
}

// Company a's rows, in the database `db` is connected to (inside the
// caller's transaction).
export async function seedCompanyA(db: Client, a: string): Promise<void> {
  await seedCompany(db, a);
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 1234.5, 'fixture')`,
    [a],
  );
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
  await seedPolicy(db, a, "Discount rules", "A new customer may get at most 15% off a first order.", 0);
}

// Company b's "Zebra" rows, in the database `db` is connected to (inside the
// caller's transaction). test/tenancy/ puts them in the dedicated database.
export async function seedCompanyB(db: Client, b: string): Promise<void> {
  // The owner has BYPASSRLS on Neon, so this sets the company only to keep
  // the habit: every write says whose row it is.
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [b]);
  await db.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Zebra Supplies')`, [b]);
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'ZAR', 2, 98765.43, 'fixture')`,
    [b],
  );
  await db.query(
    `INSERT INTO products (org_id, product_id, category_id, name, list_price, description)
     VALUES ($1, 1, 1, 'Zebra Pen', 99, 'A Zebra ballpoint pen for signing invoices.'),
            ($1, 77, 1, 'Zebra Ink', 50, 'Zebra refill ink for fountain pens.')`,
    [b],
  );
  // The same document name as a's, with a different rule: a search that
  // lost the company would return this "Zebra" rule.
  await seedPolicy(db, b, "Zebra discount rules", "Zebra customers may get at most 10% off a first order.", 1);
  await db.query(
    `INSERT INTO customers (org_id, customer_id, name, email, city)
     VALUES ($1, 1, 'Zebra Traders', 'buy@zebra.example', 'Zebracity'), ($1, 77, 'Zebra Two', 'two@zebra.example', 'Zebracity')`,
    [b],
  );
  await db.query(`INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 1, 'SO-1001', 1, '2026-06-15')`, [b]);
  await db.query(`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 5, 99)`, [b]);
  await db.query(
    `INSERT INTO staging.flat_sales (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
                                     product_name, category, unit_price, quantity)
     VALUES ($1, 1, 'SO-1001', '2026-06-15', 'Zebra Traders', 'buy@zebra.example', 'Zebracity', 'Zebra Pen', 'Zebra Supplies', 99, 5)`,
    [b],
  );
}

// Both companies in the shared database.
export async function seedTwoCompanies(a: string, b: string): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompanyA(db, a);
    await seedCompanyB(db, b);
    await db.query("COMMIT");
  });
}
