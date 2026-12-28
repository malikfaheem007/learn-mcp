import { z } from "zod";
import { highestOrderNumber, lockOrderNumbers, MAX_QUANTITY, todayUtc } from "./create-order";
import { CsvError, parseCsv, type CsvRow } from "./csv";
import type { Db } from "./db";
import { recordOrderEvents } from "./event-outbox";
import { EMAIL } from "./members";
import { PLAN_IDS, type PlanId } from "./plans";
import { TenantEnvelope } from "./tenant";

// Bulk order imports (step 12): the file's rules, the queue message and the
// tables behind it. The tool in src/import-tools.ts sends the work; the queue
// consumer in src/import-consumer.ts does it.

// One CSV row is one order with one product, so every row stands on its own
// and the queue may work through them in any order. In the order the server
// keeps the cells in, whatever order the file has them in.
export const IMPORT_COLUMNS = ["order_date", "customer_email", "product", "quantity", "unit_price"] as const;

// The whole file travels through the model's context as a tool argument, so it
// has to stay small. These also keep every message under the queue's limits:
// 128 KB for one message and 256 KB for one sendBatch call.
export const MAX_IMPORT_BYTES = 100_000;
export const MAX_IMPORT_ROWS = 1_000;
export const MAX_ROW_CHARS = 500;
export const ROWS_PER_MESSAGE = 50;

// What is wrong with the file as a whole, in words the user can act on. A bad
// ROW is not this: the consumer records it and the other rows still import.
export class ImportFileError extends Error {}

// ------------------------------------------------------------- the message

const MessageRow = z.strictObject({
  row: z.int().min(2),
  // As typed in the file, unchecked: the consumer validates them. Five cells,
  // unless the row had the wrong number of them.
  cells: z.array(z.string().max(MAX_ROW_CHARS)).min(1).max(IMPORT_COLUMNS.length + 1),
});

// What travels on the queue. The tenant envelope (src/tenant.ts) says whose
// import it is and who started it, from the verified token. It carries no
// role on purpose: the consumer looks that up again when it does the work.
// plan: the company's plan when the import started (step 20), so the
// consumer can stop if it drops meanwhile. Optional: messages queued before
// plans existed have none.
export const ImportMessage = z.strictObject({
  tenant: TenantEnvelope,
  importId: z.uuid(),
  rows: z.array(MessageRow).min(1).max(ROWS_PER_MESSAGE),
  plan: z.enum(PLAN_IDS).optional(),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

export function messagesFor(tenant: TenantEnvelope, importId: string, rows: CsvRow[], plan?: PlanId): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ tenant, importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE), ...(plan ? { plan } : {}) });
  }
  return messages;
}

// ---------------------------------------------------------------- the file

// Reads the file and checks what makes it unusable as a whole: its size, its
// header and its limits. Returns the data rows with their cells in
// IMPORT_COLUMNS order.
export function readImportFile(csv: string): CsvRow[] {
  const bytes = new TextEncoder().encode(csv).byteLength;
  if (bytes > MAX_IMPORT_BYTES) {
    throw new ImportFileError(
      `The file is ${Math.ceil(bytes / 1000)} KB and the most one import can take is ${MAX_IMPORT_BYTES / 1000} KB. Split it into smaller files, each with the header row, and import them one at a time.`,
    );
  }
  // Tabs and line breaks are fine; other control characters mean this isn't
  // plain text (an .xlsx file pasted as text, for example).
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(csv)) {
    throw new ImportFileError("This isn't plain CSV text. Export the sheet as CSV (UTF-8) and send that file's text.");
  }

  let all: CsvRow[];
  try {
    all = parseCsv(csv);
  } catch (error) {
    if (error instanceof CsvError) throw new ImportFileError(error.message);
    throw error;
  }
  const [header, ...rows] = all;
  const expected = `The first row must be exactly these columns, in any order: ${IMPORT_COLUMNS.join(", ")}.`;
  if (!header || header.row !== 1) throw new ImportFileError(`The file has no header in row 1. ${expected}`);

  // Every column must be there once, and no other: a column the server doesn't
  // use (a company, an order number) is refused rather than silently ignored.
  // Its name isn't repeated here, because it is text from the file.
  const names = header.cells.map((c) => c.toLowerCase());
  const missing = IMPORT_COLUMNS.filter((c) => !names.includes(c));
  const extra = names.filter((n) => !(IMPORT_COLUMNS as readonly string[]).includes(n)).length;
  const problems = [
    ...(missing.length > 0 ? [`missing: ${missing.join(", ")}`] : []),
    ...(extra > 0 ? [`${extra} column(s) this import doesn't use`] : []),
    ...(new Set(names).size < names.length ? ["a column appears twice"] : []),
  ];
  if (problems.length > 0) throw new ImportFileError(`The header isn't right (${problems.join("; ")}). ${expected}`);

  if (rows.length === 0) throw new ImportFileError("The file has a header but no orders under it, so there is nothing to import.");
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new ImportFileError(
      `The file has ${rows.length} orders and the most one import can take is ${MAX_IMPORT_ROWS}. Split it into smaller files, each with the header row, and import them one at a time.`,
    );
  }
  const tooLong = rows.find((r) => r.cells.join(",").length > MAX_ROW_CHARS);
  if (tooLong) {
    throw new ImportFileError(`Row ${tooLong.row} is longer than ${MAX_ROW_CHARS} characters, which no order needs. Check it for a missing line break or quote.`);
  }

  const position = IMPORT_COLUMNS.map((c) => names.indexOf(c));
  return rows.map(({ row, cells }) => ({
    row,
    // A row with the wrong number of cells can't be put in order. It goes on
    // as it is (cut after one cell too many), for the consumer to fail.
    cells: cells.length === IMPORT_COLUMNS.length ? position.map((p) => cells[p]!) : cells.slice(0, IMPORT_COLUMNS.length + 1),
  }));
}

// A fingerprint of the file's rows. The same orders give the same one, even if
// the quotes, spaces or column order differ.
export async function fingerprint(rows: CsvRow[]): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(rows.map((r) => [r.row, r.cells]))));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// -------------------------------------------------------- the imports table

export type Begun =
  // A new import, or an unfinished one to pick up again: send its rows.
  | { kind: "started" | "resumed"; importId: string }
  // This file's import is finished, with orders saved from it: send nothing.
  | { kind: "already_imported"; importId: string }
  // Another admin is importing this very file, or has.
  | { kind: "someone_else" };

// Records the import, or finds the one this file already has.
//
// A model may call a tool again after a timeout, and a person may paste the
// same file twice. A second import would save every order twice, because each
// import has its own row numbers. So the same file goes back to the same
// import. Sending its rows again is safe (the consumer skips every row already
// dealt with), and it also rescues an import whose rows never reached the
// queue.
export async function beginImport(db: Db, orgId: string, userId: string, fileSha256: string, totalRows: number): Promise<Begun> {
  // One at a time per company, so two calls with the same file at the same
  // moment can't both find nothing and both start one.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('stockroom.bulk_import'), hashtext($1))", [orgId]);

  const { rows } = await db.query<{ import_id: string; started_by: string; status: string; total_rows: number; settled: number; saved: number }>(
    `SELECT i.import_id, i.started_by, i.status, i.total_rows,
            count(r.row_number)::int AS settled,
            count(r.row_number) FILTER (WHERE r.outcome = 'saved')::int AS saved
       FROM imports i
       LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
      WHERE i.org_id = $1 AND i.file_sha256 = $2
      GROUP BY i.org_id, i.import_id
      ORDER BY i.created_at DESC
      LIMIT 1`,
    [orgId, fileSha256],
  );
  const before = rows[0];

  if (before) {
    const finished = before.settled >= before.total_rows;
    if (finished && before.saved > 0) {
      return before.started_by === userId ? { kind: "already_imported", importId: before.import_id } : { kind: "someone_else" };
    }
    if (!finished) {
      // A colleague's import that is still running is left alone. One that was
      // stopped may be taken over: it then runs under this admin's authority,
      // and any of the old messages still around are ignored.
      if (before.started_by !== userId && before.status === "running") return { kind: "someone_else" };
      await db.query("UPDATE imports SET status = 'running', reason = NULL, started_by = $3, updated_at = now() WHERE org_id = $1 AND import_id = $2", [
        orgId,
        before.import_id,
        userId,
      ]);
      return { kind: "resumed", importId: before.import_id };
    }
    // Finished with nothing saved (say, the products weren't in the catalog
    // yet): the file may be tried again, as a new import.
  }

  const importId = crypto.randomUUID();
  await db.query("INSERT INTO imports (org_id, import_id, started_by, file_sha256, total_rows) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    importId,
    userId,
    fileSha256,
    totalRows,
  ]);
  return { kind: "started", importId };
}

// Stops a running import, with the reason its owner will read. Batches of it
// that are still on the queue then write nothing. Only an import this user
// started, and only while it has rows left: a late copy of a message must not
// stop one that another admin has taken over, or one that has finished.
export async function stopImport(
  db: Db,
  orgId: string,
  importId: string,
  startedBy: string,
  status: "refused" | "failed",
  reason: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE imports i SET status = $4, reason = $5, updated_at = now()
      WHERE i.org_id = $1 AND i.import_id = $2 AND i.started_by = $3 AND i.status = 'running'
        AND i.total_rows > (SELECT count(*) FROM import_rows r WHERE r.org_id = i.org_id AND r.import_id = i.import_id)`,
    [orgId, importId, startedBy, status, reason],
  );
  return rowCount === 1;
}

// -------------------------------------------------------- saving the rows

// The oldest date an import accepts: old enough for years of history, recent
// enough to catch a slip such as 0202-03-01.
const EARLIEST_ORDER_DATE = "2000-01-01";

type CheckedRow = { date: string; email: string; product: string; quantity: number; unitPrice: string };

// Why a row can't be saved, in fixed words of our own. The file's text is
// never repeated: the reasons are stored, and later read by a model, so text
// in a file that looks like an instruction must not travel with them.
export const ROW_PROBLEMS = {
  columns: "The row doesn't have the same number of columns as the header.",
  date: `order_date must be a real date, as YYYY-MM-DD, from ${EARLIEST_ORDER_DATE} to today.`,
  email: "customer_email isn't an email address.",
  noCustomer: "No customer with this customer_email in your company.",
  noProduct: "No product with exactly this name in your catalog.",
  quantity: `quantity must be a whole number from 1 to ${MAX_QUANTITY}.`,
  price: "unit_price must be a plain number such as 1850.00.",
  gaveUp: "This row couldn't be saved after several tries. Import it again in a new file.",
} as const;

// Checks one row by itself. It finds every problem, not just the first, so
// the user can fix a row once.
export function checkRow(cells: string[]): { row: CheckedRow; problems: string[] } | { row: null; problems: string[] } {
  if (cells.length !== IMPORT_COLUMNS.length) return { row: null, problems: [ROW_PROBLEMS.columns] };
  const [date, email, product, quantity, unitPrice] = cells as [string, string, string, string, string];
  const problems: string[] = [];
  if (!z.iso.date().safeParse(date).success || date < EARLIEST_ORDER_DATE || date > todayUtc()) problems.push(ROW_PROBLEMS.date);
  if (!EMAIL.test(email)) problems.push(ROW_PROBLEMS.email);
  if (product === "") problems.push(ROW_PROBLEMS.noProduct);
  if (!/^\d{1,9}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_QUANTITY) problems.push(ROW_PROBLEMS.quantity);
  // Kept as text: a price is never turned into a floating-point number.
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(unitPrice)) problems.push(ROW_PROBLEMS.price);
  return { row: { date, email, product, quantity: Number(quantity), unitPrice }, problems };
}

// The customers (by email) and products (by name) that the rows name, as a map
// from the text typed in the file to the ID. Capitals don't matter. Text that
// matches nothing is left out; so is text that matches two different ones and
// neither exactly, because guessing would save the order to the wrong one.
async function idsFor(db: Db, orgId: string, what: "customers" | "products", typed: string[]): Promise<Map<string, string>> {
  const [id, name] = what === "customers" ? ["customer_id", "email"] : ["product_id", "name"];
  const { rows } = await db.query<{ typed: string; id: string; exact: boolean }>(
    // `what` is one of two words written above, never input.
    `SELECT t.typed, x.${id} AS id, x.${name} = t.typed AS exact
       FROM unnest($2::text[]) AS t(typed)
       JOIN ${what} x ON x.org_id = $1 AND lower(x.${name}) = lower(t.typed)`,
    [orgId, [...new Set(typed)]],
  );
  const found = new Map<string, string>();
  for (const text of new Set(rows.map((r) => r.typed))) {
    const matches = rows.filter((r) => r.typed === text);
    const match = matches.find((r) => r.exact) ?? (matches.length === 1 ? matches[0] : undefined);
    if (match) found.set(text, match.id);
  }
  return found;
}

// Whether this message may still change this import: the import must be this
// company's, started by this user, and not stopped.
async function isOpen(db: Db, orgId: string, userId: string, importId: string): Promise<boolean> {
  const { rows } = await db.query<{ started_by: string; status: string }>(
    "SELECT started_by, status FROM imports WHERE org_id = $1 AND import_id = $2",
    [orgId, importId],
  );
  return rows[0]?.started_by === userId && rows[0].status === "running";
}

// Of these rows, the ones nothing has been recorded for yet.
async function unsettled<T extends { row: number }>(db: Db, orgId: string, importId: string, rows: T[]): Promise<T[]> {
  const { rows: settled } = await db.query<{ row_number: number }>(
    "SELECT row_number FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY ($3::int[])",
    [orgId, importId, rows.map((r) => r.row)],
  );
  const done = new Set(settled.map((r) => r.row_number));
  return rows.filter((r) => !done.has(r.row));
}

type Outcome = { row: number; orderId: string | null; reason: string | null };

async function recordRows(db: Db, orgId: string, importId: string, outcomes: Outcome[]): Promise<void> {
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row_number, outcome, order_id, reason)
     SELECT $1, $2, r.row_number, CASE WHEN r.reason IS NULL THEN 'saved' ELSE 'failed' END, r.order_id, r.reason
       FROM unnest($3::int[], $4::bigint[], $5::text[]) AS r(row_number, order_id, reason)`,
    [orgId, importId, outcomes.map((o) => o.row), outcomes.map((o) => o.orderId), outcomes.map((o) => o.reason)],
  );
}

export type BatchResult = { ignored: boolean; saved: number; failed: number; skipped: number };
const IGNORED: BatchResult = { ignored: true, saved: 0, failed: 0, skipped: 0 };

// Saves one message's rows, inside ONE transaction (forTenant). The orders and
// the record that their rows are done are committed together or not at all,
// and rows already recorded are skipped, so running this twice with the same
// message, one after the other or at the same moment, saves each order once.
// Each saved order's order.created event (and any sales.threshold_reached) is
// written in that same transaction too, kept with the import's requestId.
export async function saveRows(db: Db, orgId: string, userId: string, importId: string, rows: CsvRow[], requestId: string): Promise<BatchResult> {
  // First the lock, then everything that is read: whoever waits here sees
  // what the one before it saved.
  await lockOrderNumbers(db, orgId);
  if (!(await isOpen(db, orgId, userId, importId))) return IGNORED;
  const todo = await unsettled(db, orgId, importId, rows);
  const skipped = rows.length - todo.length;
  if (todo.length === 0) return { ignored: false, saved: 0, failed: 0, skipped };

  const checked = todo.map(({ row, cells }) => ({ number: row, ...checkRow(cells) }));
  const readable = checked.flatMap((c) => (c.row ? [c.row] : []));
  const customers = await idsFor(db, orgId, "customers", readable.map((r) => r.email));
  const products = await idsFor(db, orgId, "products", readable.map((r) => r.product));

  const good: { number: number; row: CheckedRow; customerId: string; productId: string }[] = [];
  const outcomes: Outcome[] = [];
  for (const { number, row, problems } of checked) {
    const customerId = row && customers.get(row.email);
    const productId = row && products.get(row.product);
    const all = [...problems];
    // Only looked-up values that had the right shape: one reason is enough.
    if (row && !customerId && !all.includes(ROW_PROBLEMS.email)) all.push(ROW_PROBLEMS.noCustomer);
    if (row && !productId && !all.includes(ROW_PROBLEMS.noProduct)) all.push(ROW_PROBLEMS.noProduct);
    if (all.length === 0 && row && customerId && productId) good.push({ number, row, customerId, productId });
    else outcomes.push({ row: number, orderId: null, reason: all.join(" ") });
  }

  if (good.length > 0) {
    const highest = await highestOrderNumber(db, orgId);
    const orderNos = good.map((_, i) => `SO-${highest + i + 1}`);
    const inserted = await db.query<{ order_id: string; order_no: string }>(
      `INSERT INTO orders (org_id, order_no, customer_id, order_date)
       SELECT $1, o.order_no, o.customer_id, o.order_date
         FROM unnest($2::text[], $3::bigint[], $4::date[]) AS o(order_no, customer_id, order_date)
       RETURNING order_id, order_no`,
      [orgId, orderNos, good.map((g) => g.customerId), good.map((g) => g.row.date)],
    );
    const orderIds = new Map(inserted.rows.map((r) => [r.order_no, r.order_id]));
    const ids = orderNos.map((no) => orderIds.get(no)!);
    // The price is the file's: what was charged then, not today's list price.
    const lines = await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, l.order_id, l.product_id, l.quantity, l.unit_price
         FROM unnest($2::bigint[], $3::bigint[], $4::int[], $5::numeric[]) AS l(order_id, product_id, quantity, unit_price)`,
      [orgId, ids, good.map((g) => g.productId), good.map((g) => g.row.quantity), good.map((g) => g.row.unitPrice)],
    );
    // Throwing here rolls back the orders too.
    if (inserted.rowCount !== good.length || lines.rowCount !== good.length) {
      throw new Error(`import wrote ${inserted.rowCount} orders and ${lines.rowCount} lines for ${good.length} rows`);
    }
    good.forEach((g, i) => outcomes.push({ row: g.number, orderId: ids[i]!, reason: null }));
    await recordOrderEvents(db, orgId, { userId, requestId }, ids);
  }
  await recordRows(db, orgId, importId, outcomes);
  return { ignored: false, saved: good.length, failed: outcomes.length - good.length, skipped };
}

// Marks a message's remaining rows as failed, after its tries ran out. Rows
// that were saved stay saved.
export async function giveUpRows(db: Db, orgId: string, userId: string, importId: string, rows: CsvRow[]): Promise<BatchResult> {
  // The same lock as saveRows, in case a late copy of the message is still
  // being worked on.
  await lockOrderNumbers(db, orgId);
  if (!(await isOpen(db, orgId, userId, importId))) return IGNORED;
  const todo = await unsettled(db, orgId, importId, rows);
  if (todo.length > 0) await recordRows(db, orgId, importId, todo.map((r) => ({ row: r.row, orderId: null, reason: ROW_PROBLEMS.gaveUp })));
  return { ignored: false, saved: 0, failed: todo.length, skipped: rows.length - todo.length };
}
