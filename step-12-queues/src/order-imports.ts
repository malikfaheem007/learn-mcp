import { z } from "zod";
import { CsvError, parseCsv, type CsvRow } from "./csv";
import type { Db } from "./db";
import { TenantEnvelope } from "./tenant";

// Bulk order imports (step 12): the file's rules, the queue message and the
// imports table. The tool in src/import-tools.ts sends the work; the queue
// consumer does it.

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
export const ImportMessage = z.strictObject({
  tenant: TenantEnvelope,
  importId: z.uuid(),
  rows: z.array(MessageRow).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

export function messagesFor(tenant: TenantEnvelope, importId: string, rows: CsvRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_MESSAGE) {
    messages.push({ tenant, importId, rows: rows.slice(i, i + ROWS_PER_MESSAGE) });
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
// that are still on the queue then write nothing.
export async function stopImport(db: Db, orgId: string, importId: string, status: "refused" | "failed", reason: string): Promise<void> {
  await db.query("UPDATE imports SET status = $3, reason = $4, updated_at = now() WHERE org_id = $1 AND import_id = $2 AND status = 'running'", [
    orgId,
    importId,
    status,
    reason,
  ]);
}
