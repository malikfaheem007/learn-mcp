import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { MONEY_COLUMNS, readDashboard, type ChartView, type DashboardView, type TableView } from "../shared/dashboard";
import { formatDate } from "../shared/format";
import { BarChart, DataTable, KpiCard, KpiRow, WidgetShell, formatValue, type Column } from "../shared/ui";
import { useStockroomApp } from "../shared/useStockroomApp";

// Dashboard: the screen for show_dashboard (src/dashboard-tools.ts). The
// model chose the panels for the user's question; the server filled them
// with the company's data. This widget only lays them out with the widget
// library's parts: the KPI cards together at the top, then each chart and
// table in the order the model asked for. It calls no tools and holds no
// token: everything it shows came in the tool's result.

function Dashboard() {
  const state = useStockroomApp("Stockroom Dashboard");
  const data = state.result && !state.result.isError ? readDashboard(state.result.structuredContent) : null;
  return (
    <WidgetShell title={data?.title || "Sales dashboard"} state={state} waiting="Building the dashboard…">
      {data && <Panels data={data} />}
    </WidgetShell>
  );
}

function Panels({ data }: { data: DashboardView }) {
  return (
    <>
      <p className="sr-muted sr-part-subtitle">
        {data.period}
        {data.kpis.some((k) => k.previous) && data.previous ? ` · compared with ${data.previous}` : ""}
      </p>
      {data.kpis.length > 0 && (
        <KpiRow>
          {data.kpis.map((k) => (
            <KpiCard
              key={k.key}
              label={k.label}
              value={k.value}
              format={k.format}
              currency={data.currency}
              previous={k.previous}
              target={k.target}
              note={k.note}
            />
          ))}
        </KpiRow>
      )}
      {data.blocks.map((b) =>
        b.kind === "chart" ? <Chart key={b.key} chart={b} currency={data.currency} /> : <Table key={b.key} table={b} currency={data.currency} />,
      )}
    </>
  );
}

function Chart({ chart, currency }: { chart: ChartView; currency: string | null }) {
  if (chart.points.length === 0) {
    return (
      <section className="sr-part">
        <h2 className="sr-part-title">{chart.title}</h2>
        <p className="sr-muted">{chart.note ?? "No sales in the period."}</p>
      </section>
    );
  }
  return (
    <BarChart
      title={chart.title}
      subtitle={chart.note ?? undefined}
      points={chart.points}
      layout={chart.layout}
      format="money"
      currency={currency}
      caption={`${chart.title}: revenue`}
      labelHeader={chart.layout === "columns" ? "Month" : "Name"}
    />
  );
}

// A table's cells: money as amounts, dates as "9 Dec 2026", the rest as text.
function cellText(key: string, value: string | number | null, currency: string | null): string {
  if (value === null) return "";
  if (MONEY_COLUMNS.has(key)) return formatValue(value, "money", currency);
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDate(value);
  return typeof value === "number" ? formatValue(value, "count") : value;
}

function Table({ table, currency }: { table: TableView; currency: string | null }) {
  const columns: Column<TableView["rows"][number]>[] = table.columns.map((c, i) => ({
    key: c.key,
    header: c.header,
    align: c.align,
    rowHeader: i === 0 && c.key === "order_no",
    cell: (row) => cellText(c.key, row[c.key] ?? null, currency),
  }));
  return (
    <DataTable
      title={table.title}
      subtitle={table.note ?? undefined}
      columns={columns}
      rows={table.rows}
      rowKey={(row) => table.columns.map((c) => String(row[c.key] ?? "")).join("|")}
      caption={table.title}
      empty="None in the period."
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Dashboard />
  </StrictMode>,
);
