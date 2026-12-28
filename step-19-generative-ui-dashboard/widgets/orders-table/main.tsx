import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import {
  appendOrders,
  describeFilters,
  formatAmount,
  formatCount,
  formatDate,
  nextPageArguments,
  readOrdersPage,
  type OrderRow,
  type OrdersPage,
} from "../shared/format";
import { DataTable, WidgetShell, type Column } from "../shared/ui";
import { resultText, useStockroomApp } from "../shared/useStockroomApp";

// OrdersTable: the screen for list_orders (src/sales-tools.ts). The host
// renders it in a sandboxed iframe and hands it the tool's result; the widget
// only reads structuredContent, the same data the model got. It is one part
// from the widget library: a DataTable, with Load more in its footer.
//
// Load more asks for the next page itself, with app.callServerTool: the
// request goes through the host to this server's list_orders, with the
// signed-in user's own token, so it can only ever return that user's
// company's orders. The widget never talks to the server directly (the
// sandbox would block it) and never holds a token.

const COLUMNS: Column<OrderRow>[] = [
  { key: "order", header: "Order", cell: (o) => o.order_no, rowHeader: true },
  { key: "date", header: "Date", cell: (o) => formatDate(o.order_date) },
  {
    key: "customer",
    header: "Customer",
    cell: (o) => (
      <>
        {o.customer}
        <span className="sr-muted sr-small"> {o.city}</span>
      </>
    ),
  },
  { key: "lines", header: "Lines", cell: (o) => formatCount(o.lines), align: "end" },
  { key: "units", header: "Units", cell: (o) => formatCount(o.units), align: "end" },
  { key: "total", header: "Total", cell: (o) => formatAmount(o.order_total), align: "end" },
];

function OrdersTable() {
  const state = useStockroomApp("Stockroom OrdersTable");
  const { app, result } = state;

  // What the table shows: the first page from the tool result, plus every
  // page Load more fetched since. `last` is the latest page, for its cursor.
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [last, setLast] = useState<OrdersPage | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  // A new tool result (the model called list_orders again) starts the table
  // over.
  useEffect(() => {
    const page = result && !result.isError ? readOrdersPage(result.structuredContent) : null;
    setRows(page?.orders ?? []);
    setLast(page);
    setTotal(page?.total_matching ?? null);
    setMoreError(null);
  }, [result]);

  async function loadMore() {
    if (!app || !last?.next_cursor || loading) return;
    setLoading(true);
    setMoreError(null);
    try {
      const more = await app.callServerTool({ name: "list_orders", arguments: nextPageArguments(last) });
      const page = more.isError ? null : readOrdersPage(more.structuredContent);
      if (!page) {
        setMoreError(resultText(more) || "The next page couldn't be loaded. Try again.");
        return;
      }
      setRows((shown) => appendOrders(shown, page.orders));
      setLast(page);
    } catch {
      // The host refused or lost the call (not a server error message).
      setMoreError("The next page couldn't be loaded. Try again, or ask in the chat for more orders.");
    } finally {
      setLoading(false);
    }
  }

  const filters = last ? describeFilters(last.filters) : "";
  const shown =
    total !== null
      ? `Showing ${formatCount(rows.length)} of ${formatCount(total)} order${total === 1 ? "" : "s"}, newest first`
      : `Showing ${formatCount(rows.length)} orders, newest first`;

  return (
    <WidgetShell title="Orders" state={state} waiting="Loading orders…">
      {result && !result.isError && last && (
        <DataTable
          subtitle={rows.length === 0 ? filters || undefined : filters ? `${shown} · ${filters}` : shown}
          columns={COLUMNS}
          rows={rows}
          rowKey={(o) => o.order_no}
          caption="Orders: number, date, customer, lines, units and total"
          empty="No orders match."
          footer={
            <>
              {moreError && <p className="sr-error sr-table-footer">{moreError}</p>}
              {last.next_cursor && (
                <div className="sr-table-footer">
                  <button type="button" className="sr-button" onClick={loadMore} disabled={loading || !app}>
                    {loading ? "Loading…" : "Load more"}
                  </button>
                </div>
              )}
            </>
          }
        />
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
