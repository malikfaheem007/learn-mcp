import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID, seedCompany } from "../scripts/seed-my-company";
import type { Db } from "../src/db";
import { withOwner } from "./owner-db";

// The 3NF tables from migrations 0002 to 0004, checked on this run's own Neon
// branch. Tests that change data run in a transaction and roll it back, so
// every test sees the same demo company.

type Row = Record<string, unknown>;

const rowsOf = (sql: string, params: unknown[] = []): Promise<Row[]> =>
  withOwner(async (db) => (await db.query(sql, params)).rows);

// Runs `work` in a transaction that is always rolled back.
function inRolledBackTransaction(work: (db: Db) => Promise<void>): Promise<void> {
  return withOwner(async (db) => {
    await db.query("BEGIN");
    try {
      await work(db);
    } finally {
      await db.query("ROLLBACK");
    }
  });
}

// Inside a transaction a failed statement poisons the rest of it, so each
// expected failure gets a savepoint to return to.
async function expectRefused(db: Db, sql: string, message: string): Promise<void> {
  await db.query("SAVEPOINT attempt");
  await expect(db.query(sql)).rejects.toThrow(message);
  await db.query("ROLLBACK TO SAVEPOINT attempt");
}

describe("the demo company in 3NF", () => {
  it("has every order and line from the sheet, and the same revenue", async () => {
    const [counts] = await rowsOf(
      `SELECT (SELECT count(*) FROM categories  WHERE org_id = 'demo')::int AS categories,
              (SELECT count(*) FROM products    WHERE org_id = 'demo')::int AS products,
              (SELECT count(*) FROM customers   WHERE org_id = 'demo')::int AS customers,
              (SELECT count(*) FROM orders      WHERE org_id = 'demo')::int AS orders,
              (SELECT count(*) FROM order_items WHERE org_id = 'demo')::int AS order_items,
              (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'demo')::text AS revenue,
              (SELECT sum(unit_price * quantity) FROM staging.flat_sales WHERE org_id = 'demo')::text AS sheet_revenue`,
    );
    // 128 sheet rows: three list rows become 7 lines (+4), and SO-1013's two
    // rice lines become one (-1).
    expect(counts).toEqual({
      categories: 4,
      products: 11,
      customers: 8,
      orders: 60,
      order_items: 131,
      revenue: "1703715.00",
      sheet_revenue: "1703715.00",
    });
  });

  it("stores each customer's city and email once (the update anomaly is gone)", async () => {
    const rows = await rowsOf(
      `SELECT name, email, city FROM customers
        WHERE org_id = 'demo' AND name IN ('Quetta Grocers', 'Hyderabad Store') ORDER BY name`,
    );
    expect(rows).toEqual([
      { name: "Hyderabad Store", email: "hs@hyderabadstore.example", city: "Hyderabad" },
      { name: "Quetta Grocers", email: "ali@quettagrocers.example", city: "Islamabad" },
    ]);
  });

  it("has one category per product, from one list of categories", async () => {
    const categories = await rowsOf(`SELECT name FROM categories WHERE org_id = 'demo' ORDER BY name`);
    expect(categories.map((c) => c.name)).toEqual(["Beverages", "Grocery", "Household", "Snacks"]);
    const [mango] = await rowsOf(
      `SELECT c.name AS category FROM products p
         JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        WHERE p.org_id = 'demo' AND p.name = 'Mango juice 1L'`,
    );
    expect(mango).toEqual({ category: "Beverages" });
  });

  it("keeps each sale's own price, a copy on purpose", async () => {
    const rows = await rowsOf(
      `SELECT DISTINCT i.unit_price::text AS sold_at, p.list_price::text AS list_price
         FROM order_items i
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
        WHERE i.org_id = 'demo' AND p.name = 'Cooking oil 5L'
        ORDER BY sold_at`,
    );
    expect(rows).toEqual([
      { sold_at: "2750.00", list_price: "2950.00" },
      { sold_at: "2950.00", list_price: "2950.00" },
    ]);
  });

  it("can hold a product nobody has bought yet (the insert anomaly is gone)", () =>
    inRolledBackTransaction(async (db) => {
      const inserted = await db.query(
        `INSERT INTO products (org_id, category_id, name, list_price)
         SELECT 'demo', category_id, 'Green tea 100 bags', 650 FROM categories WHERE org_id = 'demo' AND name = 'Beverages'`,
      );
      expect(inserted.rowCount).toBe(1);
    }));

  it("keeps the customer and the product when an order is deleted (the delete anomaly is gone)", () =>
    inRolledBackTransaction(async (db) => {
      await db.query(`DELETE FROM orders WHERE org_id = 'demo' AND order_no = 'SO-1026'`);
      const [after] = (
        await db.query(
          `SELECT (SELECT count(*) FROM customers WHERE org_id = 'demo' AND name = 'Faisalabad Traders')::int AS customer,
                  (SELECT count(*) FROM products  WHERE org_id = 'demo' AND name = 'Laundry powder 2kg')::int AS product,
                  (SELECT count(*) FROM order_items i JOIN orders o USING (org_id, order_id)
                    WHERE o.org_id = 'demo' AND o.order_no = 'SO-1026')::int AS lines`,
        )
      ).rows;
      expect(after).toEqual({ customer: 1, product: 1, lines: 0 });
    }));
});

describe("the constraints", () => {
  it("refuse bad values", () =>
    inRolledBackTransaction(async (db) => {
      await expectRefused(
        db,
        `UPDATE order_items SET quantity = 0 WHERE org_id = 'demo' AND order_id = 1`,
        "order_items_quantity_check",
      );
      await expectRefused(db, `UPDATE customers SET email = 'not-an-email' WHERE org_id = 'demo' AND customer_id = 1`, "customers_email_check");
      await expectRefused(db, `UPDATE orders SET order_no = 'SO-1002' WHERE org_id = 'demo' AND order_no = 'SO-1001'`, "duplicate key");
      await expectRefused(db, `DELETE FROM products WHERE org_id = 'demo' AND name = 'Sugar 1kg'`, "foreign key");
    }));

  it("don't let a row point at another company's row (the company is in every key)", () =>
    inRolledBackTransaction(async (db) => {
      // Company "other" has one customer, number 999, and no orders or products.
      await db.query(`INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('other', 999, 'Other', 'o@other.example', 'Lahore')`);
      // An order line in "other" that points at the demo company's order 1 and product 1.
      await expectRefused(
        db,
        `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('other', 1, 1, 1, 100)`,
        "foreign key",
      );
      // A demo order that points at customer 999. Customer 999 exists, but in
      // "other", and the key includes the company, so it is refused.
      await expectRefused(
        db,
        `INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ('demo', 'SO-9999', 999, '2026-12-01')`,
        "foreign key",
      );
    }));
});

describe("the seed script", () => {
  it("copies the demo company into another company once", () =>
    inRolledBackTransaction(async (db) => {
      const orgId = `org-test-${crypto.randomUUID()}`;
      const first = await seedCompany(db, orgId);
      expect(first).toEqual({
        categories: 4,
        products: 11,
        customers: 8,
        orders: 60,
        order_items: 131,
        "staging.flat_sales": 128,
      });

      // The copy answers like the original.
      const [revenue] = (
        await db.query(`SELECT sum(unit_price * quantity)::text AS revenue FROM order_items WHERE org_id = $1`, [orgId])
      ).rows;
      expect(revenue).toEqual({ revenue: "1703715.00" });

      // Running it again copies nothing.
      const second = await seedCompany(db, orgId);
      expect(Object.values(second).every((n) => n === 0)).toBe(true);
    }));

  it("refuses the demo company itself and IDs that don't look like one", () =>
    withOwner(async (db) => {
      await expect(seedCompany(db, DEMO_ORG_ID)).rejects.toThrow("demo company itself");
      await expect(seedCompany(db, "postgresql://user:pw@host/db")).rejects.toThrow("doesn't look like an org ID");
    }));
});
