import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { formatDate } from "../shared/format";
import { chartPoints, readSalesSummary, type SalesChartData } from "../shared/sales";
import { BarChart, KpiCard, KpiRow, WidgetShell } from "../shared/ui";
import { useStockroomApp } from "../shared/useStockroomApp";

// SalesChart: the screen for get_sales_summary (src/sales-tools.ts). Two
// parts from the widget library: a row of KPI cards for the period's totals,
// and a BarChart of revenue:
//   - by month: one column per month, oldest first (a trend);
//   - by product or customer: one row per group, biggest first (a ranking).

const HEADINGS = { month: "Sales by month", product: "Best-selling products", customer: "Biggest customers" } as const;
const LABELS = { month: "Month", product: "Product", customer: "Customer" } as const;

function SalesChart() {
  const state = useStockroomApp("Stockroom SalesChart");
  const data = state.result && !state.result.isError ? readSalesSummary(state.result.structuredContent) : null;

  return (
    <WidgetShell title={data ? HEADINGS[data.groupBy] : "Sales"} state={state} waiting="Loading sales…">
      {data && <Chart data={data} />}
    </WidgetShell>
  );
}

function Chart({ data }: { data: SalesChartData }) {
  const period = `${data.from ? formatDate(data.from) : "First sale"} to ${data.to ? formatDate(data.to) : "now"}`;
  if (data.totals.orders === 0) {
    return <p className="sr-muted">No sales from {period}.</p>;
  }
  const shown = data.bars.length < data.totals.groups ? ` (top ${data.bars.length} of ${data.totals.groups})` : "";

  return (
    <>
      <KpiRow>
        <KpiCard label="Revenue" value={data.totals.revenue} format="money" />
        <KpiCard label="Orders" value={data.totals.orders} format="count" />
        <KpiCard label="Units" value={data.totals.units} format="count" />
      </KpiRow>
      <BarChart
        subtitle={`${period}${shown}`}
        points={chartPoints(data)}
        layout={data.groupBy === "month" ? "columns" : "rows"}
        format="money"
        caption={`${LABELS[data.groupBy]} and revenue`}
        labelHeader={LABELS[data.groupBy]}
      />
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
