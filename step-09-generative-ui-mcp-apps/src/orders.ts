import { z } from "zod";
import type { Db } from "./db";
import { plainRow, type Row } from "./questions";

// list_orders: one page of the company's orders, newest first, with optional
// filters, and a cursor for the next page.
//
// Why a cursor and not "page 3" (OFFSET): with OFFSET the database still reads
// and throws away every row before the page, and if an order is added while
// someone pages, every later page shifts by one, so a row is shown twice or
// skipped. Keyset pagination remembers where the last page ended (its date and
// order_id) and asks for the rows after that point, so each page is one quick
// index read (orders_by_date) and no row is skipped or repeated.

export interface OrderFilters {
  from: string | null; // first day, YYYY-MM-DD
  to: string | null; // last day
  customer_id: number | null;
  product_id: number | null; // orders with at least one line of this product
}

// What a cursor holds: where the last page ended, the filters it was made
// for, and whose list it is. It is opaque to the model (base64url JSON), and
// it is checked like any other input: it can only pick a position in the
// caller's own orders, never widen what the caller may see.
//
// Version 2 (step 7) is bound to the company and the user it was made for
// (book 18.12, rule 4). Another company's cursor could never show that
// company's rows anyway, because the query uses the caller's company, but it
// is refused outright, so a cursor that travels (pasted into another chat,
// shared between people) is caught, not quietly reinterpreted. Version 1
// cursors, made before the binding, are refused too: start from page one.
const Cursor = z.object({
  v: z.literal(2),
  // A short fingerprint of company and user, not the IDs themselves.
  b: z.string().regex(/^[0-9a-f]{16}$/),
  d: z.iso.date(), // order_date of the last row shown
  id: z.int().positive(), // order_id of the last row shown
  f: z.object({
    from: z.iso.date().nullable(),
    to: z.iso.date().nullable(),
    customer_id: z.int().positive().nullable(),
    product_id: z.int().positive().nullable(),
  }),
});
type Cursor = z.infer<typeof Cursor>;

// A cursor the model can't use: thrown, then turned into a clear,
// recoverable message by the tool.
export class BadCursorError extends Error {}

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// The fingerprint of whose list a cursor belongs to. A hash, so the IDs
// don't sit readable in a string the model sees.
async function ownerOf(orgId: string, userId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`list_orders:${orgId}:${userId}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function decodeCursor(text: string, filters: OrderFilters, owner: string): Promise<Cursor> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    throw new BadCursorError("That cursor isn't one list_orders gave out. Call list_orders again without a cursor to start from the newest orders.");
  }
  const cursor = Cursor.safeParse(parsed);
  if (!cursor.success) {
    throw new BadCursorError("That cursor isn't one list_orders gave out. Call list_orders again without a cursor to start from the newest orders.");
  }
  if (cursor.data.b !== owner) {
    throw new BadCursorError(
      "That cursor was made for another person or company. Call list_orders again without a cursor to start from the newest orders.",
    );
  }
  // A cursor continues one particular list. With other filters its position
  // would mean something else, so it is refused rather than guessed at.
  if (JSON.stringify(cursor.data.f) !== JSON.stringify(filters)) {
    throw new BadCursorError(
      "That cursor belongs to a list with different filters. Use the same from, to, customer_id and product_id as the call that returned it, or leave out the cursor to start again.",
    );
  }
  return cursor.data;
}

// $1 company, $2 from, $3 to, $4 customer, $5 product, $6 and $7 the cursor's
// date and order_id (NULL on the first page), $8 page size. One row more than
// the page is read, to know whether there is a next page.
const PAGE_SQL = `
  WITH page AS (
    SELECT o.order_id, o.order_no, o.order_date, o.customer_id, cu.name AS customer, cu.city
      FROM orders o
      JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
     WHERE o.org_id = $1
       AND ($2::date   IS NULL OR o.order_date >= $2::date)
       AND ($3::date   IS NULL OR o.order_date <= $3::date)
       AND ($4::bigint IS NULL OR o.customer_id = $4::bigint)
       AND ($5::bigint IS NULL OR EXISTS (
             SELECT 1 FROM order_items f
              WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::bigint))
       AND ($6::date   IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $8::int + 1
  )
  SELECT p.order_id, p.order_no, p.order_date::text AS order_date,
         p.customer_id::int AS customer_id, p.customer, p.city,
         count(i.product_id)::int AS lines,
         coalesce(sum(i.quantity), 0)::int AS units,
         coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2) AS order_total
    FROM page p
    LEFT JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
   GROUP BY p.order_id, p.order_no, p.order_date, p.customer_id, p.customer, p.city
   ORDER BY p.order_date DESC, p.order_id DESC`;

// How many orders match, for the first page only ("20 of 60").
const COUNT_SQL = `
  SELECT count(*)::int AS total
    FROM orders o
   WHERE o.org_id = $1
     AND ($2::date   IS NULL OR o.order_date >= $2::date)
     AND ($3::date   IS NULL OR o.order_date <= $3::date)
     AND ($4::bigint IS NULL OR o.customer_id = $4::bigint)
     AND ($5::bigint IS NULL OR EXISTS (
           SELECT 1 FROM order_items f
            WHERE f.org_id = o.org_id AND f.order_id = o.order_id AND f.product_id = $5::bigint))`;

export interface OrderPage {
  orders: Row[];
  next_cursor: string | null;
  total_matching: number | null; // only on the first page
}

export async function listOrders(
  db: Db,
  orgId: string,
  filters: OrderFilters,
  pageSize: number,
  cursorText: string | undefined,
  // The caller, from the tenant context: the cursor is bound to them.
  userId: string,
): Promise<OrderPage> {
  const owner = await ownerOf(orgId, userId);
  const after = cursorText ? await decodeCursor(cursorText, filters, owner) : null;
  const base = [orgId, filters.from, filters.to, filters.customer_id, filters.product_id];

  const { rows } = await db.query(PAGE_SQL, [...base, after?.d ?? null, after?.id ?? null, pageSize]);
  const hasMore = rows.length > pageSize;
  const shown = rows.slice(0, pageSize);
  const last = shown.at(-1);
  const next_cursor =
    hasMore && last ? encodeCursor({ v: 2, b: owner, d: String(last.order_date), id: Number(last.order_id), f: filters }) : null;

  let total_matching: number | null = null;
  if (!after) total_matching = (await db.query<{ total: number }>(COUNT_SQL, base)).rows[0]?.total ?? 0;

  // order_id is the database's own key, used only for the cursor; the model
  // and the user know an order by its order_no.
  return { orders: shown.map(({ order_id: _id, ...rest }) => plainRow(rest)), next_cursor, total_matching };
}
