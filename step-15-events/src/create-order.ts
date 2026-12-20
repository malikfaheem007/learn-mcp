import type { Db } from "./db";
import { recordOrderEvents, type EventCause } from "./event-outbox";
import { plainRow, type Row } from "./questions";

// create_order: records one order and its lines, all or nothing.
//
// The tool runs this inside forTenant(..., { write: true }), so everything
// below is ONE transaction: if any step fails, forTenant rolls back and no
// half-written order (an order with no lines, or some lines missing) is left
// behind. The order.created event (and sales.threshold_reached, if this
// order takes the month over the company's target) is written in this same
// transaction (src/event-outbox.ts), so an order and its events are saved
// together or not at all.

export interface NewOrder {
  customer_id: number;
  order_date: string; // YYYY-MM-DD, already checked by the tool
  lines: { product_id: number; quantity: number }[]; // already checked: 1 to 20, no product twice
}

export interface CreatedOrder {
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  lines: Row[];
  units: number;
  order_total: string;
}

// An order's limits, for create_order and for a draft order (step 11), so an
// order is checked the same way however it is made: small enough to catch a
// slip ("1000" for "10"), large enough for a real order.
export const MAX_ORDER_LINES = 20;
export const MAX_QUANTITY = 10_000;
export const MAX_BACKDATE_DAYS = 365;

// Today's date (UTC), YYYY-MM-DD.
export const todayUtc = (): string => new Date().toISOString().slice(0, 10);

// The date rule a schema can't express: today or up to MAX_BACKDATE_DAYS
// back. Returns what's wrong, with how to fix it, or null if the date is fine.
export function orderDateProblem(date: string): string | null {
  const today = todayUtc();
  const earliest = new Date(Date.now() - MAX_BACKDATE_DAYS * 86_400_000).toISOString().slice(0, 10);
  if (date > today) return `The order date ${date} is in the future (today is ${today}). Use today's date or leave the date out.`;
  if (date < earliest) {
    return `The order date ${date} is more than ${MAX_BACKDATE_DAYS} days ago (the earliest allowed is ${earliest}). Check the date with the user.`;
  }
  return null;
}

// A problem the user can fix (a customer or product that isn't theirs). The
// tool shows its message as a recoverable error.
export class OrderInputError extends Error {}

// The same words whether the row doesn't exist at all or belongs to another
// company, so the answer never tells anyone that another company has a
// customer 12 (book lesson 19.10). Used by the draft tools too.
export const notFound = (what: "Customer" | "Product", ids: number[]) =>
  `${what} ${ids.join(", ")} not found in your company. Use ${
    what === "Customer" ? "get_sales_summary (group_by customer) or list_orders" : "find_products or get_sales_summary (group_by product)"
  } to find the right ${what.toLowerCase()}_id, then try again.`;

// One order number at a time per company. Two create_order calls at the same
// moment would otherwise both read the same highest number and the second
// would fail on UNIQUE (org_id, order_no). The lock is released by COMMIT or
// ROLLBACK (it is a transaction lock, which Hyperdrive supports), and other
// companies are never made to wait. Bulk imports (step 12) take it too.
export async function lockOrderNumbers(db: Db, orgId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtext('stockroom.create_order'), hashtext($1))", [orgId]);
}

// The company's highest order number so far (1060 for SO-1060), or 1000 if it
// has none. Only meaningful while holding the lock above.
export async function highestOrderNumber(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ highest: string }>(
    "SELECT coalesce(max(substring(order_no FROM 4)::bigint), 1000) AS highest FROM orders WHERE org_id = $1",
    [orgId],
  );
  return Number(rows[0]!.highest);
}

// `cause` is who is creating the order, and in which request: it is kept
// with the order's events (the tenant envelope).
export async function createOrder(db: Db, orgId: string, order: NewOrder, cause: EventCause): Promise<CreatedOrder> {
  await lockOrderNumbers(db, orgId);

  const customer = await db.query<{ name: string; city: string }>(
    "SELECT name, city FROM customers WHERE org_id = $1 AND customer_id = $2",
    [orgId, order.customer_id],
  );
  const buyer = customer.rows[0];
  if (!buyer) throw new OrderInputError(notFound("Customer", [order.customer_id]));

  const productIds = order.lines.map((l) => l.product_id);
  const products = await db.query<{ product_id: string }>(
    "SELECT product_id FROM products WHERE org_id = $1 AND product_id = ANY ($2::bigint[])",
    [orgId, productIds],
  );
  const found = new Set(products.rows.map((p) => Number(p.product_id)));
  const missing = productIds.filter((id) => !found.has(id));
  if (missing.length > 0) throw new OrderInputError(notFound("Product", missing));

  // The next number after the company's highest (SO-1060 -> SO-1061).
  const orderNo = `SO-${(await highestOrderNumber(db, orgId)) + 1}`;

  const inserted = await db.query<{ order_id: string }>(
    `INSERT INTO orders (org_id, order_no, customer_id, order_date)
     VALUES ($1, $2, $3, $4)
     RETURNING order_id`,
    [orgId, orderNo, order.customer_id, order.order_date],
  );
  const orderId = inserted.rows[0]!.order_id;

  // The lines, with each product's CURRENT list_price copied into
  // unit_price, as designed in step 5: the price this sale was made at, which
  // must not change when the catalog price changes later. The price comes
  // from the database, never from the model.
  const lines = await db.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     SELECT $1, $2, l.product_id, l.quantity, p.list_price
       FROM unnest($3::bigint[], $4::int[]) AS l(product_id, quantity)
       JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
     RETURNING product_id, quantity, unit_price`,
    [orgId, orderId, productIds, order.lines.map((l) => l.quantity)],
  );
  // Every line must have been written. If not, throwing here makes forTenant
  // roll back the order too.
  if (lines.rowCount !== order.lines.length) {
    throw new Error(`create_order wrote ${lines.rowCount} of ${order.lines.length} lines`);
  }

  // Read back what was saved, as the order's receipt.
  const saved = await db.query(
    `SELECT p.name AS product, i.quantity, i.unit_price, (i.quantity * i.unit_price)::numeric(14,2) AS line_total
       FROM order_items i
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE i.org_id = $1 AND i.order_id = $2
      ORDER BY p.name`,
    [orgId, orderId],
  );
  const rows = saved.rows.map(plainRow);
  const total = await db.query<{ units: number; order_total: string }>(
    `SELECT sum(quantity)::int AS units, sum(quantity * unit_price)::numeric(14,2)::text AS order_total
       FROM order_items WHERE org_id = $1 AND order_id = $2`,
    [orgId, orderId],
  );

  // The events, while the order-number lock is still held (it orders them).
  await recordOrderEvents(db, orgId, cause, [orderId]);

  return {
    order_no: orderNo,
    order_date: order.order_date,
    customer: buyer.name,
    city: buyer.city,
    lines: rows,
    units: total.rows[0]!.units,
    order_total: total.rows[0]!.order_total,
  };
}
