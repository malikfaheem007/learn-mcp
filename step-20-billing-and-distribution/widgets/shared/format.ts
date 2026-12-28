// Plain functions the widgets use to read tool results and format values.
// No React and no DOM, so the tests (test/widget-format.test.ts) can run them
// in the Workers runtime like any other code.

// ------------------------------------------------------------ values

// "1703715.00" -> "1,703,715.00". The database sends money as a string so no
// cents are lost; it stays a string if it isn't a number.
export function formatAmount(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value);
  return new Intl.NumberFormat("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
}

// 12345 -> "12,345".
export function formatCount(value: number): string {
  return new Intl.NumberFormat("en").format(value);
}

// Fixed three-letter month names: the browser's locale data differs between
// hosts (en-GB writes "Sept"), and the widgets should read the same in every
// client.
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

// "2026-12-09" -> "9 Dec 2026". Read as a calendar day, straight from the
// text, so the day never shifts with the viewer's time zone.
export function formatDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  const month = match ? MONTHS[Number(match[2]) - 1] : undefined;
  if (!match || !month || Number(match[3]) < 1 || Number(match[3]) > 31) return isoDate;
  return `${Number(match[3])} ${month} ${match[1]}`;
}

// ------------------------------------------------------------ list_orders

export interface OrderRow {
  order_no: string;
  order_date: string;
  customer_id: number;
  customer: string;
  city: string;
  lines: number;
  units: number;
  order_total: string;
}

export interface OrderFilters {
  from: string | null;
  to: string | null;
  customer_id: number | null;
  product_id: number | null;
}

export interface OrdersPage {
  orders: OrderRow[];
  next_cursor: string | null;
  total_matching: number | null;
  filters: OrderFilters;
  page_size: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// Reads list_orders' structuredContent. A widget gets whatever the host hands
// it, so it checks the shape instead of trusting it; null means "not a page".
export function readOrdersPage(structured: unknown): OrdersPage | null {
  if (!isRecord(structured) || !Array.isArray(structured.orders)) return null;
  const f = isRecord(structured.filters) ? structured.filters : {};
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    orders: structured.orders.filter(isRecord).map((o) => ({
      order_no: String(o.order_no ?? ""),
      order_date: String(o.order_date ?? ""),
      customer_id: Number(o.customer_id ?? 0),
      customer: String(o.customer ?? ""),
      city: String(o.city ?? ""),
      lines: Number(o.lines ?? 0),
      units: Number(o.units ?? 0),
      order_total: String(o.order_total ?? ""),
    })),
    next_cursor: str(structured.next_cursor),
    total_matching: num(structured.total_matching),
    filters: { from: str(f.from), to: str(f.to), customer_id: num(f.customer_id), product_id: num(f.product_id) },
    page_size: num(structured.page_size) ?? 20,
  };
}

// The arguments for the next page: the same filters and page size (a cursor
// is only valid with the filters it was made for), plus the cursor. Filters
// that were not set are left out, as the model would leave them out.
export function nextPageArguments(page: OrdersPage): Record<string, unknown> {
  const args: Record<string, unknown> = { page_size: page.page_size };
  for (const [key, value] of Object.entries(page.filters)) {
    if (value !== null) args[key] = value;
  }
  if (page.next_cursor) args.cursor = page.next_cursor;
  return args;
}

// Adds a page to the rows already shown. An order already in the table is
// not added twice (for example if Load more is pressed twice quickly).
export function appendOrders(shown: OrderRow[], more: OrderRow[]): OrderRow[] {
  const seen = new Set(shown.map((o) => o.order_no));
  return [...shown, ...more.filter((o) => !seen.has(o.order_no))];
}

// A short line saying what the list is filtered by, or "" for no filters.
export function describeFilters(filters: OrderFilters): string {
  const parts: string[] = [];
  if (filters.from && filters.to) parts.push(`${formatDate(filters.from)} to ${formatDate(filters.to)}`);
  else if (filters.from) parts.push(`from ${formatDate(filters.from)}`);
  else if (filters.to) parts.push(`up to ${formatDate(filters.to)}`);
  if (filters.customer_id !== null) parts.push(`customer #${filters.customer_id}`);
  if (filters.product_id !== null) parts.push(`orders with product #${filters.product_id}`);
  return parts.join(" · ");
}
