import type { Client } from "pg";
import { seedCompany } from "../scripts/seed-my-company";
import { TEST_MODEL, vectorLiteral } from "../src/embeddings";
import { testEmbed } from "../src/test-embedder";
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

// The policy and product rows are embedded with the test embedder, as the
// tests' searches are, so a search that lost the company WOULD find the other
// company's rows: B's discount rule answers A's discount question just as
// well, and only says "Zebra".

// One policy document with one passage, for company `org` (inside the
// caller's transaction, with that company set).
async function seedPolicy(db: Client, org: string, title: string, rule: string): Promise<void> {
  await db.query(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', $2, 'fixture')`, [org, title]);
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     VALUES ($1, 'discounts', 5, $2, $3::vector, $4)`,
    [org, rule, vectorLiteral(testEmbed(rule)), TEST_MODEL],
  );
}

// Embeds every described product of company `org` with the test embedder.
async function embedProducts(db: Client, org: string): Promise<void> {
  const { rows } = await db.query<{ product_id: string; description: string }>(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
    [org],
  );
  for (const p of rows) {
    await db.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
      org,
      p.product_id,
      vectorLiteral(testEmbed(p.description)),
      TEST_MODEL,
    ]);
  }
}

// One bulk import (step 12) with one saved and one failed row.
async function seedImport(db: Client, org: string, startedBy: string, reason: string): Promise<void> {
  const { rows } = await db.query<{ import_id: string }>(
    `INSERT INTO imports (org_id, import_id, started_by, file_sha256, total_rows)
     VALUES ($1, gen_random_uuid(), $2, repeat('a', 64), 2) RETURNING import_id`,
    [org, startedBy],
  );
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason)
     VALUES ($1, $2, 2, 'saved', NULL), ($1, $2, 3, 'failed', $3)`,
    [org, rows[0]!.import_id, reason],
  );
}

// One sales report (step 13), waiting for approval. The year is one no other
// test asks for, so it never counts as somebody's unfinished report.
async function seedReport(db: Client, org: string, startedBy: string, product: string): Promise<void> {
  await db.query(
    `INSERT INTO reports (org_id, report_id, started_by, year, status, pages_done, pages_total, summary)
     VALUES ($1, gen_random_uuid(), $2, 2001, 'awaiting_approval', 1, 1, $3::jsonb)`,
    [org, startedBy, JSON.stringify({
      totals: { orders: 1, units: 5, revenue: "495.00", customers: 1, products: 1 },
      by_month: [{ month: "2001-03", orders: 1, units: 5, revenue: "495.00" }],
      top_products: [{ product_id: 1, product, orders: 1, units: 5, revenue: "495.00", share_percent: 100 }],
      top_customers: [],
    })],
  );
}

// One order.created event (step 15) in the company's outbox, naming one of
// its customers.
async function seedEvent(db: Client, org: string, userId: string, customer: string): Promise<void> {
  await db.query(
    `INSERT INTO event_outbox (org_id, seq, name, data, user_id, request_id)
     VALUES ($1, 1, 'order.created', $2::jsonb, $3, 'fixture')`,
    [org, JSON.stringify({ order_no: "SO-1001", order_date: "2001-03-01", customer_id: 1, customer, units: 5, order_total: "495.00", currency: null }), userId],
  );
}

// One audit line (step 16): a tool call by the company's user.
async function seedAudit(db: Client, org: string, userId: string): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (org_id, id, at, user_id, request_id, client_id, action, result, duration_ms)
     VALUES ($1, gen_random_uuid(), now(), $2, 'fixture', 'fixture-client', 'list_orders', 'ok', 12)`,
    [org, userId],
  );
}

// Company a's rows, in the database `db` is connected to (inside the
// caller's transaction).
// One company's billing records (step 20): an account on Free, one Checkout
// session it started and one Stripe event already handled. The IDs are new
// each run, and only letters and digits, as Stripe's are.
export async function seedBilling(db: Client, orgId: string): Promise<void> {
  const id = crypto.randomUUID().replaceAll("-", "");
  await db.query("INSERT INTO billing_accounts (org_id, plan, status) VALUES ($1, 'free', 'none')", [orgId]);
  await db.query("INSERT INTO billing_checkout_sessions (session_id, org_id, plan, created_by) VALUES ($1, $2, 'pro', 'fixture')", [`cs_test_${id}`, orgId]);
  await db.query("INSERT INTO billing_events (event_id, org_id, type, created, outcome) VALUES ($1, $2, 'checkout.session.completed', now(), 'not_paid')", [`evt_${id}`, orgId]);
}

export async function seedCompanyA(db: Client, a: string): Promise<void> {
  await seedCompany(db, a);
  await seedBilling(db, a);
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'PKR', 7, 1234.5, 'fixture')`,
    [a],
  );
  await db.query(
    `INSERT INTO company_playbook (org_id, monthly_target, product_terms, signoff_steps, updated_by)
     VALUES ($1, 250000, ARRAY['Mango juice ships in cartons of 24'], ARRAY['Sales manager checks the top five customers'], 'fixture')`,
    [a],
  );
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [a]);
  await seedPolicy(db, a, "Discount rules", "A new customer may get at most 15% off a first order.");
  await embedProducts(db, a);
  await seedImport(db, a, "fixture", "The product isn't in your catalog.");
  await seedReport(db, a, "fixture", "Mango juice 1L");
  await seedEvent(db, a, "fixture", "Corner Store");
  await seedAudit(db, a, "fixture");
}

// Company b's "Zebra" rows, in the database `db` is connected to (inside the
// caller's transaction). test/tenancy/ puts them in the dedicated database.
export async function seedCompanyB(db: Client, b: string): Promise<void> {
  // The owner has BYPASSRLS on Neon, so this sets the company only to keep
  // the habit: every write says whose row it is.
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [b]);
  await seedBilling(db, b);
  await db.query(`INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Zebra Supplies')`, [b]);
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'ZAR', 2, 98765.43, 'fixture')`,
    [b],
  );
  await db.query(
    `INSERT INTO company_playbook (org_id, monthly_target, product_terms, signoff_steps, updated_by)
     VALUES ($1, 98765, ARRAY['Zebra pens are sold by the box'], ARRAY['Zebra director signs the review'], 'fixture')`,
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
  await seedPolicy(db, b, "Zebra discount rules", "Zebra customers may get at most 10% off a first order.");
  await embedProducts(db, b);
  await seedImport(db, b, "Zebra-importer", "Zebra reason");
  await seedReport(db, b, "Zebra-reporter", "Zebra Pen");
  await seedEvent(db, b, "Zebra-seller", "Zebra Traders");
  await seedAudit(db, b, "Zebra-seller");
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
