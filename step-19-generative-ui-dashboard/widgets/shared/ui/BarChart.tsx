import { PartFrame } from "./Part";
import {
  axisMax,
  barFraction,
  columnLabel,
  compactAmount,
  formatValue,
  type ChartLayout,
  type ChartPoint,
  type PartProps,
  type ValueFormat,
} from "./parts";

// BarChart: plain SVG and HTML, no chart library, so the widget stays small
// and every line can be read.
//   layout "columns": one column per point, oldest first (a trend);
//   layout "rows":    one row per point, biggest first (a ranking).
// A point marked `estimate` (a forecast) is drawn hatched and says
// "estimate", so it is never mistaken for a recorded sale. A table with the
// same figures is kept for screen readers; the drawing is aria-hidden.
export interface BarChartProps extends PartProps {
  points: ChartPoint[];
  layout: ChartLayout;
  format: ValueFormat;
  // Read by screen readers: what the figures are ("Month and revenue").
  caption: string;
  // The heading of the label column in the screen-reader table.
  labelHeader: string;
}

export function BarChart({ title, subtitle, currency, points, layout, format, caption, labelHeader }: BarChartProps) {
  const max = axisMax(points);
  return (
    <PartFrame title={title} subtitle={subtitle}>
      {layout === "columns" ? (
        <Columns points={points} max={max} format={format} currency={currency} />
      ) : (
        <Rows points={points} max={max} format={format} currency={currency} />
      )}
      {points.some((p) => p.estimate) && <p className="sr-muted sr-chart-legend">Hatched bars are estimates, not recorded sales.</p>}
      <FiguresTable points={points} format={format} currency={currency} caption={caption} labelHeader={labelHeader} />
    </PartFrame>
  );
}

type DrawProps = { points: ChartPoint[]; max: number; format: ValueFormat; currency?: string | null };

// The SVG scales to the widget's width (viewBox); each column has a <title>,
// which shows as a tooltip on hover.
function Columns({ points, max, format, currency }: DrawProps) {
  const width = 600;
  const height = 220;
  const top = 10;
  const bottom = 30; // room for the labels
  const left = 44; // room for the axis
  const plot = height - top - bottom;
  const slot = (width - left) / Math.max(points.length, 1);
  const barWidth = Math.min(48, slot * 0.7);

  return (
    <svg className="sr-chart-svg" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <defs>
        {/* The hatching for estimates: stripes in the accent colour. */}
        <pattern id="sr-estimate" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect className="sr-chart-estimate-bg" width="6" height="6" />
          <line className="sr-chart-estimate-line" x1="0" y1="0" x2="0" y2="6" />
        </pattern>
      </defs>
      {[0, 0.25, 0.5, 0.75, 1].map((g) => {
        const y = top + plot * (1 - g);
        return (
          <g key={g}>
            <line className="sr-chart-grid" x1={left} x2={width} y1={y} y2={y} />
            <text className="sr-chart-axis" x={left - 6} y={y + 4} textAnchor="end">
              {compactAmount(max * g)}
            </text>
          </g>
        );
      })}
      {points.map((p, i) => {
        const h = plot * barFraction(p.value, max);
        const x = left + slot * i + (slot - barWidth) / 2;
        return (
          <g key={p.key}>
            <rect
              className={p.estimate ? "sr-chart-bar sr-chart-bar-estimate" : "sr-chart-bar"}
              x={x}
              y={top + plot - h}
              width={barWidth}
              height={Math.max(h, 1)}
              rx={3}
            >
              <title>{`${p.label}: ${formatValue(p.valueText, format, currency)}${p.estimate ? " (estimate)" : ""}`}</title>
            </rect>
            <text className="sr-chart-axis" x={x + barWidth / 2} y={height - 10} textAnchor="middle">
              {columnLabel(p.label, points.length)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function Rows({ points, max, format, currency }: DrawProps) {
  return (
    <ol className="sr-chart-rows" aria-hidden="true">
      {points.map((p) => (
        <li key={p.key} className="sr-chart-row">
          <div className="sr-chart-row-label">
            <span>{p.label}</span>
            {p.detail && <span className="sr-muted sr-small"> {p.detail}</span>}
          </div>
          <div className="sr-chart-track">
            <div
              className={p.estimate ? "sr-chart-fill sr-chart-fill-estimate" : "sr-chart-fill"}
              style={{ width: `${barFraction(p.value, max) * 100}%` }}
            />
          </div>
          <div className="sr-chart-row-value">
            {formatValue(p.valueText, format, currency)}
            {p.share !== null && p.share !== undefined && <span className="sr-muted"> · {p.share}%</span>}
            {p.estimate && <span className="sr-muted"> · estimate</span>}
          </div>
        </li>
      ))}
    </ol>
  );
}

// Hidden from sight, read by screen readers. The hiding is on a wrapping
// <div>, not the <table>: a table ignores height and overflow and keeps its
// full height, which made the page taller than the frame in ChatGPT.
function FiguresTable({ points, format, currency, caption, labelHeader }: Omit<DrawProps, "max"> & { caption: string; labelHeader: string }) {
  const shares = points.some((p) => p.share !== null && p.share !== undefined);
  return (
    <div className="sr-visually-hidden">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{labelHeader}</th>
            <th scope="col">Value</th>
            {shares && <th scope="col">Share</th>}
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.key}>
              <th scope="row">{p.detail ? `${p.label} (${p.detail})` : p.label}</th>
              <td>
                {formatValue(p.valueText, format, currency)}
                {p.estimate ? " (estimate)" : ""}
              </td>
              {shares && <td>{p.share === null || p.share === undefined ? "" : `${p.share}%`}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
