import type { ReactNode } from "react";
import { PartFrame } from "./Part";
import type { Align, PartProps } from "./parts";

// DataTable: rows of records (orders, customers, products), one column per
// field. A widget says what each column shows; the table does the rest:
// sticky header, numbers right-aligned, scrolling inside the widget past a
// few dozen rows, and an optional footer (a Load more button).
//
// Every cell is rendered by React as text, so a name like <img onerror=...>
// is shown, never run (test/widget-escaping.test.ts).
export interface Column<Row> {
  key: string;
  header: string;
  cell: (row: Row) => ReactNode;
  align?: Align;
  // The first column can be the row's header (an order number), in a
  // monospace font, which a screen reader announces with each cell.
  rowHeader?: boolean;
}

export interface DataTableProps<Row> extends Omit<PartProps, "currency"> {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  // Read by screen readers: what the table lists.
  caption: string;
  // Shown instead of the table when there are no rows.
  empty?: string;
  footer?: ReactNode;
}

export function DataTable<Row>({ title, subtitle, columns, rows, rowKey, caption, empty = "Nothing to show.", footer }: DataTableProps<Row>) {
  return (
    <PartFrame title={title} subtitle={subtitle}>
      {rows.length === 0 ? (
        <p className="sr-muted">{empty}</p>
      ) : (
        <div className="sr-table-scroll">
          <table className="sr-table">
            <caption className="sr-visually-hidden">{caption}</caption>
            <thead>
              <tr>
                {columns.map((c) => (
                  <th key={c.key} scope="col" className={c.align === "end" ? "sr-num" : undefined}>
                    {c.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={rowKey(row)}>
                  {columns.map((c) => {
                    const className = [c.align === "end" ? "sr-num" : "", c.rowHeader ? "sr-row-header" : ""].filter(Boolean).join(" ") || undefined;
                    return c.rowHeader ? (
                      <th key={c.key} scope="row" className={className}>
                        {c.cell(row)}
                      </th>
                    ) : (
                      <td key={c.key} className={className}>
                        {c.cell(row)}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {footer}
    </PartFrame>
  );
}
