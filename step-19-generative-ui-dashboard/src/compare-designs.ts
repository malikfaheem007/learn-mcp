import type { Db } from "./db";

// compare_designs asks one question twice: once of staging.flat_sales, the
// spreadsheet as it arrived, and once of the normalized tables. Where the two
// answers differ, the flat design is giving a wrong or messy answer, and the
// explanation names the anomaly behind it.
//
// Both queries return rows of (label, value), both as text, so the server can
// line them up by label. $1 is always the signed-in user's company.

export const COMPARISON_NAMES = [
  "customer_cities",
  "product_categories",
  "best_customers",
  "revenue_by_city",
  "revenue_by_category",
] as const;

export type ComparisonName = (typeof COMPARISON_NAMES)[number];

interface Comparison {
  about: string;
  // What label and value mean, for the model reading the result.
  label: string;
  value: string;
  flatSql: string;
  normalizedSql: string;
  // Why the answers differ. Written for any company, so it names the kind of
  // problem, not a particular customer: the differences show the real rows.
  explanation: string;
}

export const COMPARISONS: Record<ComparisonName, Comparison> = {
  customer_cities: {
    about: "Which city each customer is in.",
    label: "customer",
    value: "city (several, comma-separated, if the design disagrees with itself)",
    flatSql: `
      SELECT customer_name AS label,
             string_agg(DISTINCT customer_city, ', ' ORDER BY customer_city) AS value
        FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_name`,
    normalizedSql: `
      SELECT name AS label, city AS value
        FROM customers
       WHERE org_id = $1`,
    explanation:
      "Update anomaly. The sheet types the customer's city again on every order line, so when a customer moves only the new rows get the new city and the old rows keep the old one: the sheet gives that customer two cities. In 3NF the city is stored once, on the customer's row in customers, so a move changes one row and every answer agrees.",
  },

  product_categories: {
    about: "Which category each product is in.",
    label: "product",
    value: "category (several, separated by '; ', if the design disagrees with itself)",
    flatSql: `
      SELECT product_name AS label,
             string_agg(DISTINCT category, '; ' ORDER BY category) AS value
        FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY product_name`,
    normalizedSql: `
      SELECT p.name AS label, c.name AS value
        FROM products p
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1`,
    explanation:
      "Two problems. First normal form: some sheet cells hold several products and several categories at once, so the sheet lists a 'product' that is really a list. Update anomaly: the category is free text typed on every row, so one mistyped row puts a product in a second category. In 3NF each product has one row and points at one row in categories, so neither can happen.",
  },

  best_customers: {
    about: "How much each customer spent, by customer name and email.",
    label: "customer <email>",
    value: "revenue",
    flatSql: `
      SELECT customer_name || ' <' || customer_email || '>' AS label,
             sum(unit_price * quantity)::numeric(14,2)::text AS value
        FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_name, customer_email`,
    normalizedSql: `
      SELECT cu.name || ' <' || cu.email || '>' AS label,
             sum(i.unit_price * i.quantity)::numeric(14,2)::text AS value
        FROM customers cu
        JOIN orders o       ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items i  ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE cu.org_id = $1
       GROUP BY cu.customer_id, cu.name, cu.email`,
    explanation:
      "Update anomaly. The sheet copies the customer's email onto every row, so one row with a mistyped email looks like a second customer and their spending is split in two. In 3NF the email is stored once, on the customer, and every order points at the customer by key, so all of their spending adds up in one place.",
  },

  revenue_by_city: {
    about: "Revenue for each city.",
    label: "city",
    value: "revenue",
    flatSql: `
      SELECT customer_city AS label,
             sum(unit_price * quantity)::numeric(14,2)::text AS value
        FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY customer_city`,
    normalizedSql: `
      SELECT cu.city AS label,
             sum(i.unit_price * i.quantity)::numeric(14,2)::text AS value
        FROM customers cu
        JOIN orders o       ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        JOIN order_items i  ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE cu.org_id = $1
       GROUP BY cu.city`,
    explanation:
      "Update anomaly. A customer who moved has rows under both cities in the sheet, so their revenue is split between the old city and the new one, and the old city still shows sales from a customer who has left. In 3NF the city belongs to the customer, so all of a customer's revenue counts where they are now. The sheet is a copy taken when the company moved to the normalized tables, so orders added since then are only in the normalized design: a difference in the overall total comes from those newer orders, not from the anomaly.",
  },

  revenue_by_category: {
    about: "Revenue for each product category.",
    label: "category",
    value: "revenue",
    flatSql: `
      SELECT category AS label,
             sum(unit_price * quantity)::numeric(14,2)::text AS value
        FROM staging.flat_sales
       WHERE org_id = $1
       GROUP BY category`,
    normalizedSql: `
      SELECT c.name AS label,
             sum(i.unit_price * i.quantity)::numeric(14,2)::text AS value
        FROM order_items i
        JOIN products p   ON p.org_id = i.org_id AND p.product_id = i.product_id
        JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE i.org_id = $1
       GROUP BY c.name`,
    explanation:
      "First normal form and update anomaly. Sheet rows that hold several products have a list of categories in one cell, so their revenue lands in a made-up category like 'Grocery, Grocery', and a mistyped category gets revenue of its own. In 3NF every line points at one product and every product at one category, so all revenue lands in a real category. The sheet is a copy taken when the company moved to the normalized tables, so orders added since then are only in the normalized design: a difference in the overall total comes from those newer orders, not from the anomaly.",
  },
};

export interface LabelledValue {
  label: string;
  value: string | null;
}

export interface Difference {
  label: string;
  flat: string | null; // null: the flat sheet has no such label
  normalized: string | null; // null: the normalized tables have no such label
}

export interface ComparisonResult {
  flat: LabelledValue[];
  normalized: LabelledValue[];
  differences: Difference[];
}

// Runs both queries for one company and lines the answers up by label.
export async function runComparison(db: Db, orgId: string, name: ComparisonName): Promise<ComparisonResult> {
  const comparison = COMPARISONS[name];
  const flat = await labelled(db, comparison.flatSql, orgId);
  const normalized = await labelled(db, comparison.normalizedSql, orgId);

  const flatByLabel = new Map(flat.map((r) => [r.label, r.value]));
  const normalizedByLabel = new Map(normalized.map((r) => [r.label, r.value]));
  const labels = [...new Set([...flatByLabel.keys(), ...normalizedByLabel.keys()])].sort();
  const differences: Difference[] = [];
  for (const label of labels) {
    const inFlat = flatByLabel.get(label) ?? null;
    const inNormalized = normalizedByLabel.get(label) ?? null;
    if (inFlat !== inNormalized) differences.push({ label, flat: inFlat, normalized: inNormalized });
  }
  return { flat, normalized, differences };
}

// `sql` is one of the fixed queries above, never input; both sides get the
// same ORDER BY so their rows come back in the same order.
async function labelled(db: Db, sql: string, orgId: string): Promise<LabelledValue[]> {
  const result = await db.query<{ label: string; value: string | null }>(`${sql} ORDER BY label`, [orgId]);
  return result.rows.map((r) => ({ label: r.label, value: r.value }));
}
