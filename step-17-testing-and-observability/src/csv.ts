// A small CSV reader for bulk_import_orders (step 12): the format spreadsheets
// export (RFC 4180). A cell may be wrapped in double quotes, and then it may
// hold commas, line breaks and, written twice, double quotes themselves.
//
// It only splits text into cells. What the cells mean is checked elsewhere
// (src/order-imports.ts), and nothing in them is ever run or obeyed.

export interface CsvRow {
  // The row's number as a spreadsheet shows it, counting from 1 and counting
  // blank rows too, so "row 17" is the row the user sees as 17.
  row: number;
  cells: string[];
}

export class CsvError extends Error {}

export function parseCsv(text: string): CsvRow[] {
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false; // inside a quoted cell
  let row = 1;

  const endCell = () => {
    cells.push(cell.trim());
    cell = "";
  };
  const endRow = () => {
    endCell();
    // A blank row (nothing, or only commas) is counted but not kept.
    if (cells.some((c) => c !== "")) rows.push({ row, cells });
    cells = [];
    row += 1;
  };

  // Excel starts a UTF-8 file with an invisible byte order mark.
  const source = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (ch === ",") endCell();
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && source[i + 1] === "\n") i++;
      endRow();
    } else cell += ch;
  }
  if (quoted) throw new CsvError(`Row ${row} opens a double quote that is never closed, so the rest of the file can't be read.`);
  if (cell !== "" || cells.length > 0) endRow();
  return rows;
}
