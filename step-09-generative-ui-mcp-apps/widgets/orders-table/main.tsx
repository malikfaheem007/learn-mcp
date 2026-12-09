import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { Status } from "../shared/Status";
import { useStockroomApp } from "../shared/useStockroomApp";

// OrdersTable: the screen for list_orders. For now only a shell that proves
// the build, the ui:// resource and the host connection work; the table
// itself comes in the next stage.
function OrdersTable() {
  const state = useStockroomApp("Stockroom OrdersTable");
  const orders = (state.result?.structuredContent as { orders?: unknown[] } | undefined)?.orders;
  return (
    <main className="sr-widget">
      <h1 className="sr-heading">Orders</h1>
      <Status state={state} waiting="Loading orders…" />
      {orders && <p>{orders.length} order(s) received.</p>}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
