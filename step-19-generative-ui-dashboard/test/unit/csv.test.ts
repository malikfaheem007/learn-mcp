import { describe, expect, it } from "vitest";
import { CsvError, parseCsv } from "../../src/csv";

// The CSV reader behind bulk_import_orders: only splitting text into cells.
// What the cells mean is checked in src/order-imports.ts (integration tests).

describe("parseCsv", () => {
  it("splits rows and cells, trimming spaces", () => {
    expect(parseCsv("sku, qty\nA-1 , 2\n")).toEqual([
      { row: 1, cells: ["sku", "qty"] },
      { row: 2, cells: ["A-1", "2"] },
    ]);
  });

  it("keeps commas, line breaks and doubled quotes inside a quoted cell", () => {
    expect(parseCsv('name,note\n"Lahore, PK","said ""hi""\nthen left"')).toEqual([
      { row: 1, cells: ["name", "note"] },
      { row: 2, cells: ["Lahore, PK", 'said "hi"\nthen left'] },
    ]);
  });

  it("reads Windows line endings (\\r\\n) as one break", () => {
    expect(parseCsv("a,b\r\nc,d\r\n").map((r) => r.cells)).toEqual([["a", "b"], ["c", "d"]]);
  });

  it("skips blank rows but still counts them, so row numbers match the spreadsheet", () => {
    expect(parseCsv("a\n\n,,\nb").map((r) => r.row)).toEqual([1, 4]);
  });

  it("drops Excel's byte order mark", () => {
    expect(parseCsv("﻿sku\nA-1")[0]!.cells).toEqual(["sku"]);
  });

  it("reads a last row with no line break after it", () => {
    expect(parseCsv("a,b")).toEqual([{ row: 1, cells: ["a", "b"] }]);
  });

  it("gives nothing for an empty file", () => {
    expect(parseCsv("")).toEqual([]);
  });

  it("names the row of a quote that is never closed", () => {
    expect(() => parseCsv('a\n"open,b\nc')).toThrow(CsvError);
    expect(() => parseCsv('a\n"open,b\nc')).toThrow(/Row 2/);
  });

  it("keeps text that looks like a formula or SQL as plain text", () => {
    expect(parseCsv("=HYPERLINK(\"x\"),'; DROP TABLE orders; --")[0]!.cells).toEqual(['=HYPERLINK("x")', "'; DROP TABLE orders; --"]);
  });
});
