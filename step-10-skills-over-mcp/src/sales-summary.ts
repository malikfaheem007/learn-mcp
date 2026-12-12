import type { Db } from "./db";
import { plainRow, SALES, type Period, type Row } from "./questions";

// get_sales_summary: totals for the period, grouped by month, product or
// customer. It starts from the same SALES CTE as answer_business_question
// (src/questions.ts), so the company and the period are applied in one place
// and both tools agree on every figure.
//
// Parameters: $1 company, $2 from, $3 to (from SALES), $4 the most groups.

export const GROUP_BYS = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BYS)[number];

// Each grouping is fixed SQL written here; the model only picks the name.
// Every row has the same value columns (orders, units, revenue,
// share_percent), so the tool's result has one shape. share_percent is the
// group's share of ALL the period's revenue, not just of the groups shown.
const GROUPED_SQL: Record<GroupBy, string> = {
  // The most recent $4 months of the period, shown oldest first.
  month: `
    WITH ${SALES},
    grouped AS (
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             sum(quantity)::int AS units,
             sum(line_total) AS revenue,
             100 * sum(line_total) / nullif(sum(sum(line_total)) OVER (), 0) AS share
        FROM sales
       GROUP BY 1
       ORDER BY 1 DESC
       LIMIT $4
    )
    SELECT month, orders, units, revenue::numeric(14,2) AS revenue, round(share, 1) AS share_percent
      FROM grouped
     ORDER BY month`,

  // The $4 products with the most revenue.
  product: `
    WITH ${SALES}
    SELECT p.product_id::int AS product_id, p.name AS product, c.name AS category,
           count(DISTINCT s.order_id)::int AS orders,
           sum(s.quantity)::int AS units,
           sum(s.line_total)::numeric(14,2) AS revenue,
           round(100 * sum(s.line_total) / nullif(sum(sum(s.line_total)) OVER (), 0), 1) AS share_percent
      FROM sales s
      JOIN products p   ON p.org_id = $1 AND p.product_id = s.product_id
      JOIN categories c ON c.org_id = $1 AND c.category_id = p.category_id
     GROUP BY p.product_id, p.name, c.name
     ORDER BY revenue DESC, product
     LIMIT $4`,

  // The $4 customers who spent the most.
  customer: `
    WITH ${SALES}
    SELECT cu.customer_id::int AS customer_id, cu.name AS customer, cu.city,
           count(DISTINCT s.order_id)::int AS orders,
           sum(s.quantity)::int AS units,
           sum(s.line_total)::numeric(14,2) AS revenue,
           round(100 * sum(s.line_total) / nullif(sum(sum(s.line_total)) OVER (), 0), 1) AS share_percent
      FROM sales s
      JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
     GROUP BY cu.customer_id, cu.name, cu.city
     ORDER BY revenue DESC, customer
     LIMIT $4`,
};

// The whole period in one row, so the model sees the total even when only the
// top few groups are listed. groups counts every group, shown or not.
const TOTALS_SQL: Record<GroupBy, string> = {
  month: `count(DISTINCT date_trunc('month', order_date))`,
  product: `count(DISTINCT product_id)`,
  customer: `count(DISTINCT customer_id)`,
};

export interface SalesSummary {
  columns: string[];
  rows: Row[];
  totals: { orders: number; units: number; revenue: string; groups: number };
}

export async function salesSummary(
  db: Db,
  orgId: string,
  groupBy: GroupBy,
  period: Period,
  limit: number,
): Promise<SalesSummary> {
  const grouped = await db.query(GROUPED_SQL[groupBy], [orgId, period.from, period.to, limit]);
  const totals = await db.query<SalesSummary["totals"]>(
    `WITH ${SALES}
     SELECT count(DISTINCT order_id)::int AS orders,
            coalesce(sum(quantity), 0)::int AS units,
            coalesce(sum(line_total), 0)::numeric(14,2)::text AS revenue,
            ${TOTALS_SQL[groupBy]}::int AS groups
       FROM sales`,
    [orgId, period.from, period.to],
  );
  return {
    columns: grouped.fields.map((f) => f.name),
    rows: grouped.rows.map(plainRow),
    totals: totals.rows[0] ?? { orders: 0, units: 0, revenue: "0.00", groups: 0 },
  };
}
