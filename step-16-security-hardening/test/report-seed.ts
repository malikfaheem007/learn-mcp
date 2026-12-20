import { withOwner } from "./owner-db";

// Orders for the sales report tests (test/report-workflow.test.ts and
// test/report-tools.test.ts), written as the owner.

// `orders` orders spread over 2025, with one or two lines each, for 12
// products and 40 customers, plus one order on each side of the year.
export async function seedOrders(orgId: string, orders: number, url?: string): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Drinks')", [orgId]);
    await db.query(
      "INSERT INTO products (org_id, product_id, category_id, name, list_price) SELECT $1, n, 1, 'Product ' || n, 100 FROM generate_series(1, 12) n",
      [orgId],
    );
    await db.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, n, 'Customer ' || n, 'c' || n || '@example.com', 'Lahore' FROM generate_series(1, 40) n",
      [orgId],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
       SELECT $1, n, 'SO-' || (1000 + n), 1 + n % 40, date '2025-01-01' + (n * 7) % 365 FROM generate_series(1, $2::int) n`,
      [orgId, orders],
    );
    await db.query(
      `INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date)
       VALUES ($1, 500001, 'SO-500001', 1, '2024-12-31'), ($1, 500002, 'SO-500002', 1, '2026-01-01')`,
      [orgId],
    );
    // Prices with odd cents, so a rounding mistake would show.
    await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, 1 + order_id % 12, 1 + order_id % 5, 10.01 + (order_id % 97) / 100.0 FROM orders WHERE org_id = $1
       UNION ALL
       SELECT $1, order_id, 1 + (order_id + 5) % 12, 2, 3.33 FROM orders WHERE org_id = $1 AND order_id % 3 = 0`,
      [orgId],
    );
    await db.query("COMMIT");
  }, url);
}
