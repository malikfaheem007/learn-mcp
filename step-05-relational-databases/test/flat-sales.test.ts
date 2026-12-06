import { describe, expect, it } from "vitest";
import { withClient } from "../src/db";

// Migration 0001 loads the messy spreadsheet on purpose. These tests keep the
// mess we teach with (and that compare_designs will show) from disappearing
// in a later edit. Every query reads the demo company only: other tests copy
// the sheet into companies of their own on the same branch.

type Row = Record<string, unknown>;
const query = (sql: string): Promise<Row[]> => withClient(async (db) => (await db.query(sql)).rows);

describe("staging.flat_sales, the spreadsheet as it arrived", () => {
  it("holds a year of the demo company's order lines", async () => {
    const [summary] = await query(
      `SELECT count(*)::int AS lines, count(DISTINCT order_no)::int AS orders,
              count(DISTINCT date_trunc('month', order_date))::int AS months
         FROM staging.flat_sales
        WHERE org_id = 'demo'`,
    );
    expect(summary).toEqual({ lines: 128, orders: 60, months: 12 });
  });

  it("gives Quetta Grocers two cities (the update anomaly)", async () => {
    const rows = await query(
      `SELECT DISTINCT customer_city FROM staging.flat_sales
        WHERE org_id = 'demo' AND customer_name = 'Quetta Grocers' ORDER BY customer_city`,
    );
    expect(rows.map((r) => r.customer_city)).toEqual(["Islamabad", "Quetta"]);
  });

  it("has three cells with several products (breaking 1NF)", async () => {
    const rows = await query(
      `SELECT row_no FROM staging.flat_sales WHERE org_id = 'demo' AND product_name LIKE '%,%' ORDER BY row_no`,
    );
    expect(rows.map((r) => r.row_no)).toEqual([31, 68, 110]);
  });

  it("keeps the only Laundry powder sale on Faisalabad Traders' only order (the delete anomaly)", async () => {
    const rows = await query(
      `SELECT order_no, customer_name FROM staging.flat_sales
        WHERE org_id = 'demo' AND product_name LIKE '%Laundry powder%'
       UNION
       SELECT order_no, customer_name FROM staging.flat_sales
        WHERE org_id = 'demo' AND customer_name = 'Faisalabad Traders'`,
    );
    expect(rows).toEqual([{ order_no: "SO-1026", customer_name: "Faisalabad Traders" }]);
  });

  it("can't hold a product nobody has bought yet (the insert anomaly)", async () => {
    await expect(
      query(
        `INSERT INTO staging.flat_sales (org_id, row_no, product_name, category, unit_price)
         VALUES ('demo', 999, 'Green tea 100 bags', 'Beverages', 650.00)`,
      ),
    ).rejects.toThrow('null value in column "order_no"');
  });
});
