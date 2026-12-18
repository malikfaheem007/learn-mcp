import type { Db } from "./db";

// The yearly sales report (step 13): its figures and its row in the reports
// table. The Workflow in src/report-workflow.ts runs these functions, one or
// two per step, each inside forTenant. Nothing here knows about Workflows.

// Orders read by one step. Together with MAX_PAGES this keeps a run inside the
// Workers Free limits: each page is two database connections, and one run may
// make 50 outside requests. A company with more orders than this in one year
// gets a clear refusal, never a report with orders missing.
export const PAGE_SIZE = 1_000;
export const MAX_PAGES = 10;
export const MAX_ORDERS = PAGE_SIZE * MAX_PAGES;

// Products and customers listed in the report. It is read in a chat.
export const TOP = 10;

// ---------------------------------------------------------- reading the year

// What the first step fixes for the whole run.
export type Scope = {
  orders: number;
  // The highest order ID at that moment. Every page stops there, so an order
  // saved while the report is being built is left out of all of it, instead of
  // being counted in one page and missed in another.
  lastOrderId: string;
  pages: number;
};

const firstDay = (year: number) => `${year}-01-01`;
const lastDay = (year: number) => `${year}-12-31`;

export async function yearScope(db: Db, orgId: string, year: number): Promise<Scope> {
  const { rows } = await db.query<{ orders: number; last: string | null }>(
    `SELECT count(*)::int AS orders, max(order_id)::text AS last
       FROM orders
      WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date`,
    [orgId, firstDay(year), lastDay(year)],
  );
  const { orders, last } = rows[0]!;
  return { orders, lastOrderId: last ?? "0", pages: Math.ceil(orders / PAGE_SIZE) };
}

// One group's figures. cents is a whole number, so adding pages together never
// rounds. (A JavaScript number is exact up to 90 trillion in any currency.)
export type Figures = { orders: number; units: number; cents: number };

// What one page adds to the report: small totals with IDs, and no names or
// emails. A step's result is stored by Cloudflare and shown in its dashboard,
// so a customer's details stay in the database.
export type PageTotals = {
  orders: number;
  lastOrderId: string | null;
  months: ({ month: string } & Figures)[];
  products: ({ id: string } & Figures)[];
  customers: ({ id: string } & Figures)[];
};

// The next PAGE_SIZE orders after the ID `after`, added up by the database. An
// order is always whole within one page, so orders can be counted per page and
// added.
//
// Parameters: $1 company, $2 and $3 the year, $4 after this order ID, $5 up to
// this one, $6 the page size.
const FIGURES = "count(DISTINCT order_id)::int AS orders, sum(quantity)::int AS units, (sum(line_total) * 100)::bigint AS cents";
const PAGE_SQL = `
  WITH page AS (
    SELECT order_id, customer_id, order_date
      FROM orders
     WHERE org_id = $1 AND order_date BETWEEN $2::date AND $3::date
       AND order_id > $4::bigint AND order_id <= $5::bigint
     ORDER BY order_id
     LIMIT $6
  ),
  lines AS (
    SELECT p.order_id, p.customer_id, p.order_date, i.product_id, i.quantity, i.quantity * i.unit_price AS line_total
      FROM page p
      JOIN order_items i ON i.org_id = $1 AND i.order_id = p.order_id
  )
  SELECT (SELECT count(*)::int FROM page) AS orders,
         (SELECT max(order_id)::text FROM page) AS "lastOrderId",
         (SELECT coalesce(json_agg(m), '[]') FROM (SELECT to_char(order_date, 'YYYY-MM') AS month, ${FIGURES} FROM lines GROUP BY 1) m) AS months,
         (SELECT coalesce(json_agg(x), '[]') FROM (SELECT product_id::text AS id, ${FIGURES} FROM lines GROUP BY 1) x) AS products,
         (SELECT coalesce(json_agg(c), '[]') FROM (SELECT customer_id::text AS id, ${FIGURES} FROM lines GROUP BY 1) c) AS customers`;

export async function readPage(db: Db, orgId: string, year: number, after: string, upTo: string): Promise<PageTotals> {
  const { rows } = await db.query<PageTotals>(PAGE_SQL, [orgId, firstDay(year), lastDay(year), after, upTo, PAGE_SIZE]);
  return rows[0]!;
}

// ---------------------------------------------------------- adding it up

type Ranked = { id: string; orders: number; units: number; revenue: string; share_percent: number };

// The whole year, still without names.
export type ReportTotals = {
  totals: { orders: number; units: number; revenue: string; customers: number; products: number };
  by_month: { month: string; orders: number; units: number; revenue: string }[];
  top_products: Ranked[];
  top_customers: Ranked[];
};

const money = (cents: number) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

function addInto(sums: Map<string, Figures>, key: string, f: Figures): void {
  const sum = sums.get(key) ?? { orders: 0, units: 0, cents: 0 };
  sums.set(key, { orders: sum.orders + f.orders, units: sum.units + f.units, cents: sum.cents + f.cents });
}

// Adds the pages together. Pure arithmetic: the same pages always give the same
// report, however often it runs.
export function addUp(year: number, pages: PageTotals[]): ReportTotals {
  const months = new Map<string, Figures>();
  const products = new Map<string, Figures>();
  const customers = new Map<string, Figures>();
  for (const page of pages) {
    for (const m of page.months) addInto(months, m.month, m);
    for (const p of page.products) addInto(products, p.id, p);
    for (const c of page.customers) addInto(customers, c.id, c);
  }
  const all = { orders: 0, units: 0, cents: 0 };
  for (const m of months.values()) {
    all.orders += m.orders;
    all.units += m.units;
    all.cents += m.cents;
  }

  // The most revenue first; equal revenue goes by ID, so the order is fixed.
  const top = (sums: Map<string, Figures>): Ranked[] =>
    [...sums]
      .sort(([idA, a], [idB, b]) => b.cents - a.cents || Number(idA) - Number(idB))
      .slice(0, TOP)
      .map(([id, f]) => ({
        id,
        orders: f.orders,
        units: f.units,
        revenue: money(f.cents),
        share_percent: all.cents === 0 ? 0 : Math.round((1000 * f.cents) / all.cents) / 10,
      }));

  return {
    totals: { orders: all.orders, units: all.units, revenue: money(all.cents), customers: customers.size, products: products.size },
    // All twelve, so a month with no sales shows as zero instead of missing.
    by_month: Array.from({ length: 12 }, (_, i) => {
      const month = `${year}-${String(i + 1).padStart(2, "0")}`;
      const f = months.get(month) ?? { orders: 0, units: 0, cents: 0 };
      return { month, orders: f.orders, units: f.units, revenue: money(f.cents) };
    }),
    top_products: top(products),
    top_customers: top(customers),
  };
}

// ---------------------------------------------------------- the reports table

// The finished report, as saved and as shown.
export type ReportSummary = Omit<ReportTotals, "top_products" | "top_customers"> & {
  top_products: (Omit<Ranked, "id"> & { product_id: number; product: string })[];
  top_customers: (Omit<Ranked, "id"> & { customer_id: number; customer: string })[];
};

export type StoppedStatus = "refused" | "expired" | "failed";

export type UnfinishedStatus = "building" | "awaiting_approval";

// Records a new report, or finds the unfinished one this person already has for
// that year: the same question asked twice is one run, not two.
export async function beginReport(db: Db, orgId: string, userId: string, year: number): Promise<{ reportId: string; isNew: boolean; status: UnfinishedStatus }> {
  const made = await db.query<{ report_id: string }>(
    `INSERT INTO reports (org_id, report_id, started_by, year)
     VALUES ($1, gen_random_uuid(), $2, $3)
     ON CONFLICT (org_id, started_by, year) WHERE status IN ('building', 'awaiting_approval') DO NOTHING
     RETURNING report_id`,
    [orgId, userId, year],
  );
  if (made.rows[0]) return { reportId: made.rows[0].report_id, isNew: true, status: "building" };
  const found = await db.query<{ report_id: string; status: UnfinishedStatus }>(
    `SELECT report_id, status FROM reports
      WHERE org_id = $1 AND started_by = $2 AND year = $3 AND status IN ('building', 'awaiting_approval')`,
    [orgId, userId, year],
  );
  // It finished between the two statements: the caller can simply try again.
  if (!found.rows[0]) throw new Error("The unfinished report has just finished");
  return { reportId: found.rows[0].report_id, isNew: false, status: found.rows[0].status };
}

// Writes how far the reading is. It sets values and never adds to them, and
// never goes back, so a repeated or late attempt can't spoil the progress.
// false: this person has no such report being built, so there is nothing to
// work on.
export async function recordProgress(db: Db, orgId: string, userId: string, reportId: string, pagesDone: number, pagesTotal: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE reports
        SET pages_done = greatest(pages_done, $4), pages_total = greatest(pages_total, $5, $4), updated_at = now()
      WHERE org_id = $1 AND started_by = $2 AND report_id = $3 AND status = 'building'`,
    [orgId, userId, reportId, pagesDone, pagesTotal],
  );
  return rowCount === 1;
}

// Gives the top products and customers their names and saves the report. Only a
// report still being built is written. If an earlier attempt already saved it,
// that one stays as it is and counts as done.
export async function saveReport(db: Db, orgId: string, userId: string, reportId: string, report: ReportTotals): Promise<boolean> {
  const nameOf = async (sql: string, ids: string[]) =>
    new Map((await db.query<{ id: string; name: string }>(sql, [orgId, ids])).rows.map((r) => [r.id, r.name]));
  const products = await nameOf("SELECT product_id::text AS id, name FROM products WHERE org_id = $1 AND product_id = ANY($2::bigint[])", report.top_products.map((p) => p.id));
  const customers = await nameOf("SELECT customer_id::text AS id, name FROM customers WHERE org_id = $1 AND customer_id = ANY($2::bigint[])", report.top_customers.map((c) => c.id));
  const summary: ReportSummary = {
    ...report,
    top_products: report.top_products.map(({ id, ...f }) => ({ product_id: Number(id), product: products.get(id) ?? "(deleted product)", ...f })),
    top_customers: report.top_customers.map(({ id, ...f }) => ({ customer_id: Number(id), customer: customers.get(id) ?? "(deleted customer)", ...f })),
  };
  const saved = await db.query(
    `UPDATE reports SET status = 'awaiting_approval', summary = $4::jsonb, updated_at = now()
      WHERE org_id = $1 AND started_by = $2 AND report_id = $3 AND status = 'building'`,
    [orgId, userId, reportId, JSON.stringify(summary)],
  );
  if (saved.rowCount === 1) return true;
  const before = await db.query("SELECT 1 FROM reports WHERE org_id = $1 AND started_by = $2 AND report_id = $3 AND status = 'awaiting_approval'", [orgId, userId, reportId]);
  return before.rowCount === 1;
}

// Publishes a report that is waiting for approval, naming the admin who
// approved it. If an earlier attempt already published it for the same admin,
// that counts as done. false: the report isn't waiting any more (it expired or
// was stopped), so nothing was published.
export async function publishReport(db: Db, orgId: string, reportId: string, approverId: string): Promise<boolean> {
  const published = await db.query(
    `UPDATE reports SET status = 'published', approved_by = $3, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status = 'awaiting_approval'`,
    [orgId, reportId, approverId],
  );
  if (published.rowCount === 1) return true;
  const before = await db.query("SELECT 1 FROM reports WHERE org_id = $1 AND report_id = $2 AND status = 'published' AND approved_by = $3", [orgId, reportId, approverId]);
  return before.rowCount === 1;
}

// Ends an unfinished report without publishing it. One that already ended keeps
// its first outcome.
export async function stopReport(db: Db, orgId: string, reportId: string, status: StoppedStatus, reason: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE reports SET status = $3, reason = $4, updated_at = now()
      WHERE org_id = $1 AND report_id = $2 AND status IN ('building', 'awaiting_approval')`,
    [orgId, reportId, status, reason],
  );
  return rowCount === 1;
}
