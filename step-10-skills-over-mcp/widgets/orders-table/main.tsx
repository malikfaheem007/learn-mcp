import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import "./orders-table.css";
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
import { Status } from "../shared/Status";
import { resultText, useStockroomApp } from "../shared/useStockroomApp";

// OrdersTable: the screen for list_orders (src/sales-tools.ts). The host
// renders it in a sandboxed iframe and hands it the tool's result; the widget
// only reads structuredContent, the same data the model got.
//
// Load more asks for the next page itself, with app.callServerTool: the
// request goes through the host to this server's list_orders, with the
// signed-in user's own token, so it can only ever return that user's
// company's orders. The widget never talks to the server directly (the
// sandbox would block it) and never holds a token.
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

  return (
    <main className="sr-widget">
      <h1 className="sr-heading">Orders</h1>
      {/* Connecting, waiting for list_orders, or its error; nothing once
          there is a good result. */}
      <Status state={state} waiting="Loading orders…" />
      {result && !result.isError && last && (
        <>
          <p className="sr-muted ot-summary">
            {rows.length === 0
              ? "No orders match."
              : total !== null
                ? `Showing ${formatCount(rows.length)} of ${formatCount(total)} order${total === 1 ? "" : "s"}, newest first`
                : `Showing ${formatCount(rows.length)} orders, newest first`}
            {filters && ` · ${filters}`}
          </p>
          {rows.length > 0 && (
            <div className="ot-scroll">
              <table className="ot-table">
                <thead>
                  <tr>
                    <th scope="col">Order</th>
                    <th scope="col">Date</th>
                    <th scope="col">Customer</th>
                    <th scope="col" className="ot-num">
                      Lines
                    </th>
                    <th scope="col" className="ot-num">
                      Units
                    </th>
                    <th scope="col" className="ot-num">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((o) => (
                    <tr key={o.order_no}>
                      <th scope="row" className="ot-order">
                        {o.order_no}
                      </th>
                      <td className="ot-date">{formatDate(o.order_date)}</td>
                      <td>
                        {o.customer}
                        <span className="sr-muted ot-city"> {o.city}</span>
                      </td>
                      <td className="ot-num">{formatCount(o.lines)}</td>
                      <td className="ot-num">{formatCount(o.units)}</td>
                      <td className="ot-num">{formatAmount(o.order_total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {moreError && <p className="sr-error ot-more-error">{moreError}</p>}
          {last.next_cursor && (
            <div className="ot-actions">
              <button type="button" className="sr-button" onClick={loadMore} disabled={loading || !app}>
                {loading ? "Loading…" : "Load more"}
              </button>
            </div>
          )}
        </>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
