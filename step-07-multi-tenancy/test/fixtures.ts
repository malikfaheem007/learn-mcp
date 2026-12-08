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

// Company a's rows, in the database `db` is connected to (inside the
// caller's transaction).
export async function seedCompanyA(db: Client, a: string): Promise<void> {
  await seedCompany(db, a);
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 1234.5, 'fixture')`,
    [a],
  );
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
    `INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 1, 1, 'Zebra Pen', 99), ($1, 77, 1, 'Zebra Ink', 50)`,
    [b],
  );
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
