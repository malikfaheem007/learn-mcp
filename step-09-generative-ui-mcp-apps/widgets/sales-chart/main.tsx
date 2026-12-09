import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { Status } from "../shared/Status";
import { useStockroomApp } from "../shared/useStockroomApp";

// SalesChart: a placeholder, so the build and the ui:// resource can be tested now.
// No tool shows it yet; the sales chart comes in a later stage.
function SalesChart() {
  const state = useStockroomApp("Stockroom SalesChart");
  return (
    <main className="sr-widget">
      <h1 className="sr-heading">Sales</h1>
      <Status state={state} waiting="Loading sales…" />
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
