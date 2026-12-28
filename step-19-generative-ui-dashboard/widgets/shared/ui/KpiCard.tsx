import type { ReactNode } from "react";
import { changeBetween, formatValue, progressTowards, type PartProps, type ValueFormat } from "./parts";

// KpiCard: one headline number. Optionally its change from a previous period
// ("▲ 12.5% vs Jul to Sep") and its progress towards a target (a bar). Put
// several in a KpiRow for a row of headline figures.
export interface KpiCardProps extends Pick<PartProps, "currency"> {
  label: string;
  value: string | number;
  format: ValueFormat;
  // The same figure for the period before, and what to call that period.
  previous?: { value: string | number; label: string };
  // A target for the figure (the company playbook's monthly target).
  target?: { value: string | number; label?: string };
  // One muted line under the number, for anything else worth saying.
  note?: string;
}

const ARROW = { up: "▲", down: "▼", flat: "■" } as const;

export function KpiCard({ label, value, format, currency, previous, target, note }: KpiCardProps) {
  const change = previous ? changeBetween(value, previous.value) : null;
  const progress = target ? progressTowards(value, target.value) : null;
  return (
    <div className="sr-kpi">
      <dt className="sr-kpi-label">{label}</dt>
      <dd className="sr-kpi-value">{formatValue(value, format, currency)}</dd>
      {change && previous && (
        <dd className={`sr-kpi-change sr-kpi-${change.direction}`}>
          <span aria-hidden="true">{ARROW[change.direction]} </span>
          {change.percent === null ? "new" : `${change.direction === "down" ? "" : change.direction === "up" ? "+" : ""}${change.percent}%`}
          <span className="sr-muted"> vs {previous.label}</span>
        </dd>
      )}
      {progress && target && (
        <dd className="sr-kpi-target">
          <div
            className="sr-meter"
            role="progressbar"
            aria-label={`${label} towards ${target.label ?? "target"}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress.fraction * 100)}
          >
            <div className="sr-meter-fill" style={{ width: `${progress.fraction * 100}%` }} />
          </div>
          <span className="sr-muted">
            {progress.percent}% of {target.label ?? "target"} ({formatValue(target.value, format, currency)})
          </span>
        </dd>
      )}
      {note && <dd className="sr-muted sr-kpi-note">{note}</dd>}
    </div>
  );
}

// A row of KPI cards. A <dl>, so a screen reader reads "Revenue, 1,703,715.00".
export function KpiRow({ children }: { children: ReactNode }) {
  return <dl className="sr-kpi-row">{children}</dl>;
}
