import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { Status } from "../shared/Status";
import { useStockroomApp } from "../shared/useStockroomApp";

// OrderForm: a placeholder, so the build and the ui:// resource can be tested now.
// No tool shows it yet; the order form comes in a later stage.
function OrderForm() {
  const state = useStockroomApp("Stockroom OrderForm");
  return (
    <main className="sr-widget">
      <h1 className="sr-heading">New order</h1>
      <Status state={state} waiting="Loading the order form…" />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
