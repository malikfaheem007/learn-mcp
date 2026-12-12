import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import "./sales-chart.css";
import { formatAmount, formatCount, formatDate } from "../shared/format";
import { barFraction, compactAmount, niceMax, readSalesSummary, type Bar, type SalesChartData } from "../shared/sales";
import { Status } from "../shared/Status";
import { useStockroomApp } from "../shared/useStockroomApp";

// SalesChart: the screen for get_sales_summary (src/sales-tools.ts). It draws
// revenue as bars with plain SVG and HTML, no chart library, so the widget
// stays small and every line of it can be read.
//   - by month: one column per month, oldest first (a trend);
//   - by product or customer: one row per group, biggest first (a ranking).
// A table with the same figures is kept for screen readers.

function SalesChart() {
  const state = useStockroomApp("Stockroom SalesChart");
  const data = state.result && !state.result.isError ? readSalesSummary(state.result.structuredContent) : null;
  const what = data ? { month: "Sales by month", product: "Best-selling products", customer: "Biggest customers" }[data.groupBy] : "Sales";

  return (
    <main className="sr-widget">
      <h1 className="sr-heading">{what}</h1>
      <Status state={state} waiting="Loading sales…" />
      {data && <Chart data={data} />}
    </main>
  );
}

function Chart({ data }: { data: SalesChartData }) {
  const period = `${data.from ? formatDate(data.from) : "First sale"} to ${data.to ? formatDate(data.to) : "now"}`;
  if (data.totals.orders === 0) {
    return <p className="sr-muted">No sales from {period}.</p>;
  }
  const max = niceMax(Math.max(...data.bars.map((b) => b.revenue)));
  const shown = data.bars.length < data.totals.groups ? ` (top ${data.bars.length} of ${data.totals.groups})` : "";

  return (
    <>
      <dl className="sc-totals">
        <div>
          <dt>Revenue</dt>
          <dd>{formatAmount(data.totals.revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(data.totals.orders)}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{formatCount(data.totals.units)}</dd>
        </div>
      </dl>
      <p className="sr-muted sc-period">
        {period}
        {shown}
      </p>
      {data.groupBy === "month" ? <MonthColumns bars={data.bars} max={max} /> : <RankingRows bars={data.bars} max={max} />}
      <FiguresTable data={data} />
    </>
  );
}

// One column per month. The SVG scales to the widget's width (viewBox), and
// each column has a <title>, which shows as a tooltip on hover.
function MonthColumns({ bars, max }: { bars: Bar[]; max: number }) {
  const width = 600;
  const height = 220;
  const top = 10;
  const bottom = 30; // room for the month labels
  const left = 44; // room for the axis labels
  const plot = height - top - bottom;
  const slot = (width - left) / Math.max(bars.length, 1);
  const barWidth = Math.min(48, slot * 0.7);
  const gridlines = [0, 0.25, 0.5, 0.75, 1];

  return (
    <svg className="sc-svg" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      {gridlines.map((g) => {
        const y = top + plot * (1 - g);
        return (
          <g key={g}>
            <line className="sc-grid" x1={left} x2={width} y1={y} y2={y} />
            <text className="sc-axis" x={left - 6} y={y + 4} textAnchor="end">
              {compactAmount(max * g)}
            </text>
          </g>
        );
      })}
      {bars.map((bar, i) => {
        const h = plot * barFraction(bar.revenue, max);
        const x = left + slot * i + (slot - barWidth) / 2;
        return (
          <g key={bar.key}>
            <rect className="sc-bar" x={x} y={top + plot - h} width={barWidth} height={Math.max(h, 1)} rx={3}>
              <title>{`${bar.label}: ${formatAmount(bar.revenueText)} from ${bar.orders} orders`}</title>
            </rect>
            <text className="sc-axis" x={x + barWidth / 2} y={height - 10} textAnchor="middle">
              {bars.length > 8 ? bar.label.slice(0, 3) : bar.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

// One row per product or customer, biggest first, with a bar for its revenue.
function RankingRows({ bars, max }: { bars: Bar[]; max: number }) {
  return (
    <ol className="sc-rows" aria-hidden="true">
      {bars.map((bar) => (
        <li key={bar.key} className="sc-row">
          <div className="sc-row-label">
            <span>{bar.label}</span>
            {bar.detail && <span className="sr-muted sc-detail"> {bar.detail}</span>}
          </div>
          <div className="sc-track">
            <div className="sc-fill" style={{ width: `${barFraction(bar.revenue, max) * 100}%` }} />
          </div>
          <div className="sc-row-value">
            {formatAmount(bar.revenueText)}
            {bar.share !== null && <span className="sr-muted"> · {bar.share}%</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

// The same figures as a table, hidden from sight but read by screen readers
// (the chart above is aria-hidden). The hiding is on a wrapping <div>, not
// the <table>: a table ignores height and overflow and keeps its full height,
// which made the page taller than the frame and gave it a scrollbar in ChatGPT.
function FiguresTable({ data }: { data: SalesChartData }) {
  const label = { month: "Month", product: "Product", customer: "Customer" }[data.groupBy];
  return (
    <div className="sc-visually-hidden">
      <table>
        <caption>{label}, revenue, orders and units</caption>
        <thead>
          <tr>
            <th scope="col">{label}</th>
            <th scope="col">Revenue</th>
            <th scope="col">Share</th>
            <th scope="col">Orders</th>
            <th scope="col">Units</th>
          </tr>
        </thead>
        <tbody>
          {data.bars.map((bar) => (
            <tr key={bar.key}>
              <th scope="row">{bar.detail ? `${bar.label} (${bar.detail})` : bar.label}</th>
              <td>{formatAmount(bar.revenueText)}</td>
              <td>{bar.share === null ? "" : `${bar.share}%`}</td>
              <td>{bar.orders}</td>
              <td>{bar.units}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
