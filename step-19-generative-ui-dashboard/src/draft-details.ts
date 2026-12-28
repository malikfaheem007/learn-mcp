import { notFound } from "./create-order";
import type { Db } from "./db";
import type { Draft, DraftLine } from "./user-state";

// The Neon half of the draft order (step 11). The draft itself lives in the
// user's UserState Durable Object and holds IDs only; everything a person
// reads (names, cities, prices) and every "is this really ours?" comes from
// here, under row-level security, with the company in every WHERE clause.
// The tools run these inside forTenant.

// Checks that a draft's new customer and products are the company's own.
// Returns the message for the first problem, or null. The message is the
// same for an ID that belongs to another company as for one that doesn't
// exist (create_order's notFound).
export async function draftIdsProblem(db: Db, orgId: string, customerId: number | undefined, lines: DraftLine[]): Promise<string | null> {
  if (customerId !== undefined) {
    const found = await db.query("SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2", [orgId, customerId]);
    if (found.rowCount === 0) return notFound("Customer", [customerId]);
  }
  // Only lines being added need checking; quantity 0 takes a line off.
  const productIds = lines.filter((l) => l.quantity > 0).map((l) => l.product_id);
  if (productIds.length > 0) {
    const found = await db.query<{ product_id: string }>(
      "SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY ($2::bigint[])",
      [orgId, productIds],
    );
    const ours = new Set(found.rows.map((p) => Number(p.product_id)));
    const missing = productIds.filter((id) => !ours.has(id));
    if (missing.length > 0) return notFound("Product", missing);
  }
  return null;
}

// A draft as the user sees it.
export interface DraftDetails {
  customer_id: number | null;
  customer: string | null;
  city: string | null;
  order_date: string | null;
  lines: { product_id: number; product: string | null; quantity: number; list_price: string | null; line_total: string | null }[];
  // At today's list prices. The order itself takes the prices at submit time.
  estimated_total: string | null;
  // Anything that would stop the draft becoming an order.
  problems: string[];
}

// The draft with names and today's list prices. Money is added up in
// Postgres (numeric), never in JavaScript floats.
export async function draftDetails(db: Db, orgId: string, draft: Draft): Promise<DraftDetails> {
  let customer: { name: string; city: string } | undefined;
  if (draft.customer_id !== null) {
    customer = (
      await db.query<{ name: string; city: string }>("SELECT name, city FROM customers WHERE org_id = $1 AND customer_id = $2", [orgId, draft.customer_id])
    ).rows[0];
  }

  const priced = await db.query<{
    product_id: string;
    product: string | null;
    quantity: number;
    list_price: string | null;
    line_total: string | null;
    estimated_total: string | null;
  }>(
    `SELECT l.product_id, p.name AS product, l.quantity,
            p.list_price::text AS list_price,
            (l.quantity * p.list_price)::numeric(14,2)::text AS line_total,
            (sum(l.quantity * p.list_price) OVER ())::numeric(14,2)::text AS estimated_total
       FROM unnest($2::bigint[], $3::int[]) AS l(product_id, quantity)
       LEFT JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
      ORDER BY l.product_id`,
    [orgId, draft.lines.map((l) => l.product_id), draft.lines.map((l) => l.quantity)],
  );
  const lines = priced.rows.map((r) => ({
    product_id: Number(r.product_id),
    product: r.product,
    quantity: r.quantity,
    list_price: r.list_price,
    line_total: r.line_total,
  }));

  const problems: string[] = [];
  if (draft.customer_id === null) problems.push("No customer yet: add one with add_to_draft (customer_id).");
  else if (!customer) problems.push(`Customer ${draft.customer_id} is no longer in your company: choose another with add_to_draft.`);
  if (lines.length === 0) problems.push("No products yet: add them with add_to_draft (lines).");
  for (const line of lines.filter((l) => l.product === null)) {
    problems.push(`Product ${line.product_id} is no longer in your company: take it off with add_to_draft (quantity 0).`);
  }

  return {
    customer_id: draft.customer_id,
    customer: customer?.name ?? null,
    city: customer?.city ?? null,
    order_date: draft.order_date,
    lines,
    // Only a total of every line: one product missing would make it wrong.
    estimated_total: lines.length > 0 && lines.every((l) => l.product !== null) ? (priced.rows[0]?.estimated_total ?? null) : null,
    problems,
  };
}
