import type { Db } from "./db";

// The ten business questions answer_business_question can answer. Each one
// is SQL we wrote and reviewed here, never SQL from the model: the model only
// picks a name from this list and, optionally, a period and a row limit.
//
// Every query gets the same parameters, always as $1, $2, ... and never
// pasted into the SQL text:
//   $1  the company (org_id), always the signed-in user's, from the token
//   $2  first day of the period, or NULL for "from the beginning"
//   $3  last day of the period, or NULL for "up to now"
//   $4  the most rows to return (only the questions that list things)

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "order_summary",
  "largest_orders",
  "price_changes",
  "slow_products",
  "lapsed_customers",
] as const;

export type QuestionName = (typeof QUESTION_NAMES)[number];

interface Question {
  // One line the model reads to choose the right question.
  about: string;
  // True if the query ends in LIMIT $4.
  usesLimit: boolean;
  sql: string;
}

// Every question starts from this: the company's own order lines in the
// period, one row per line, with the line's total. It is the only place the
// company and the period are applied, so no question can forget them. It is
// fixed text written here, not input. get_sales_summary (src/sales-summary.ts)
// starts from it too, with the same $1, $2 and $3.
export const SALES = `
  sales AS (
    SELECT o.order_id, o.order_no, o.order_date, o.customer_id,
           i.product_id, i.quantity, i.unit_price,
           i.quantity * i.unit_price AS line_total
      FROM orders o
      JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1
       AND ($2::date IS NULL OR o.order_date >= $2::date)
       AND ($3::date IS NULL OR o.order_date <= $3::date)
  )`;

// Joins from a sale to its product, category or customer also match on the
// company ($1), so a join can never reach another company's row.
export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    about: "Revenue and number of orders for each month of the period.",
    usesLimit: false,
    sql: `
      WITH ${SALES}
      SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
             count(DISTINCT order_id)::int AS orders,
             sum(line_total)::numeric(14,2) AS revenue
        FROM sales
       GROUP BY 1
       ORDER BY 1`,
  },

  top_products: {
    about: "The products that brought in the most revenue, with units sold.",
    usesLimit: true,
    sql: `
      WITH ${SALES}
      SELECT p.name AS product, c.name AS category,
             sum(s.quantity)::int AS units_sold,
             sum(s.line_total)::numeric(14,2) AS revenue
        FROM sales s
        JOIN products p   ON p.org_id = $1 AND p.product_id = s.product_id
        JOIN categories c ON c.org_id = $1 AND c.category_id = p.category_id
       GROUP BY p.product_id, p.name, c.name
       ORDER BY revenue DESC, product
       LIMIT $4`,
  },

  best_customers: {
    about: "The customers who spent the most, with their number of orders (who bought the most).",
    usesLimit: true,
    sql: `
      WITH ${SALES}
      SELECT cu.name AS customer, cu.city,
             count(DISTINCT s.order_id)::int AS orders,
             sum(s.line_total)::numeric(14,2) AS revenue
        FROM sales s
        JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
       GROUP BY cu.customer_id, cu.name, cu.city
       ORDER BY revenue DESC, customer
       LIMIT $4`,
  },

  revenue_by_category: {
    about: "Revenue, units and share of revenue for each product category.",
    usesLimit: false,
    sql: `
      WITH ${SALES}
      SELECT c.name AS category,
             sum(s.quantity)::int AS units_sold,
             sum(s.line_total)::numeric(14,2) AS revenue,
             round(100 * sum(s.line_total) / sum(sum(s.line_total)) OVER (), 1) AS share_percent
        FROM sales s
        JOIN products p   ON p.org_id = $1 AND p.product_id = s.product_id
        JOIN categories c ON c.org_id = $1 AND c.category_id = p.category_id
       GROUP BY c.category_id, c.name
       ORDER BY revenue DESC, category`,
  },

  revenue_by_city: {
    about: "Revenue, customers and orders for each city, by where each customer is now.",
    usesLimit: false,
    sql: `
      WITH ${SALES}
      SELECT cu.city,
             count(DISTINCT cu.customer_id)::int AS customers,
             count(DISTINCT s.order_id)::int AS orders,
             sum(s.line_total)::numeric(14,2) AS revenue
        FROM sales s
        JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
       GROUP BY cu.city
       ORDER BY revenue DESC, cu.city`,
  },

  order_summary: {
    about: "One row of totals: orders, revenue, average order value, largest order, first and last order date.",
    usesLimit: false,
    sql: `
      WITH ${SALES},
      per_order AS (
        SELECT order_id, min(order_date) AS order_date,
               sum(line_total) AS order_total, count(*) AS lines
          FROM sales
         GROUP BY order_id
      )
      SELECT count(*)::int AS orders,
             coalesce(sum(order_total), 0)::numeric(14,2) AS revenue,
             round(avg(order_total), 2) AS average_order_value,
             max(order_total)::numeric(14,2) AS largest_order,
             round(avg(lines), 1) AS average_lines_per_order,
             min(order_date)::text AS first_order_date,
             max(order_date)::text AS last_order_date
        FROM per_order`,
  },

  largest_orders: {
    about: "The biggest single orders by value, with customer, date and number of lines.",
    usesLimit: true,
    sql: `
      WITH ${SALES}
      SELECT s.order_no, s.order_date::text AS order_date, cu.name AS customer,
             count(*)::int AS lines,
             sum(s.quantity)::int AS units,
             sum(s.line_total)::numeric(14,2) AS order_total
        FROM sales s
        JOIN customers cu ON cu.org_id = $1 AND cu.customer_id = s.customer_id
       GROUP BY s.order_id, s.order_no, s.order_date, cu.name
       ORDER BY order_total DESC, s.order_no
       LIMIT $4`,
  },

  price_changes: {
    about: "Products sold at more than one price, with each price's first and last sale and today's list price.",
    usesLimit: false,
    sql: `
      WITH ${SALES},
      by_price AS (
        SELECT product_id, unit_price,
               min(order_date) AS first_sold, max(order_date) AS last_sold,
               sum(quantity) AS units
          FROM sales
         GROUP BY product_id, unit_price
      )
      SELECT p.name AS product, b.unit_price AS sold_at,
             b.first_sold::text AS first_sold, b.last_sold::text AS last_sold,
             b.units::int AS units, p.list_price AS list_price_now
        FROM by_price b
        JOIN products p ON p.org_id = $1 AND p.product_id = b.product_id
       WHERE b.product_id IN (SELECT product_id FROM by_price GROUP BY product_id HAVING count(*) > 1)
       ORDER BY p.name, b.first_sold`,
  },

  slow_products: {
    about: "The products that sold the fewest units in the period, including any that didn't sell at all.",
    usesLimit: true,
    sql: `
      WITH ${SALES}
      SELECT p.name AS product, c.name AS category,
             coalesce(sum(s.quantity), 0)::int AS units_sold,
             coalesce(sum(s.line_total), 0)::numeric(14,2) AS revenue,
             max(s.order_date)::text AS last_sold
        FROM products p
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
        LEFT JOIN sales s ON s.product_id = p.product_id
       WHERE p.org_id = $1
       GROUP BY p.product_id, p.name, c.name
       ORDER BY units_sold, product
       LIMIT $4`,
  },

  lapsed_customers: {
    about: "Customers by how long ago their last order in the period was, longest first (who has stopped buying).",
    usesLimit: true,
    sql: `
      WITH ${SALES},
      last_order AS (
        SELECT customer_id, max(order_date) AS last_date FROM sales GROUP BY customer_id
      ),
      -- "How long ago" is counted to the end of the period, or to the
      -- company's latest order if the period has no end.
      period_end AS (
        SELECT coalesce($3::date, (SELECT max(order_date) FROM orders WHERE org_id = $1)) AS day
      )
      SELECT cu.name AS customer, cu.city,
             l.last_date::text AS last_order_date,
             (SELECT day FROM period_end) - l.last_date AS days_since_last_order
        FROM customers cu
        LEFT JOIN last_order l ON l.customer_id = cu.customer_id
       WHERE cu.org_id = $1
       ORDER BY l.last_date NULLS FIRST, customer
       LIMIT $4`,
  },
};

export interface Period {
  from: string | null;
  to: string | null;
}

export type Cell = string | number | null;
export type Row = Record<string, Cell>;

// Runs one named question for one company. orgId comes from the verified
// token (see sales-tools.ts); nothing here takes it from the model.
export async function runQuestion(
  db: Db,
  orgId: string,
  name: QuestionName,
  period: Period,
  limit: number,
): Promise<{ columns: string[]; rows: Row[] }> {
  const question = QUESTIONS[name];
  const values: unknown[] = [orgId, period.from, period.to];
  if (question.usesLimit) values.push(limit);
  const result = await db.query(question.sql, values);
  return { columns: result.fields.map((f) => f.name), rows: result.rows.map(plainRow) };
}

// pg returns numbers as numbers, numeric as exact strings ("1703715.00") and
// dates as Date objects. Turn anything that isn't a plain value into text, so
// the result is the same JSON in every client.
export function plainRow(row: Record<string, unknown>): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (value === null || typeof value === "string" || typeof value === "number") out[key] = value;
    else if (value instanceof Date) out[key] = value.toISOString().slice(0, 10);
    else out[key] = String(value);
  }
  return out;
}
