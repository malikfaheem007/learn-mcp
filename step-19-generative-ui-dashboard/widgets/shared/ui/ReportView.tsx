import type { ReactNode } from "react";
import { PartFrame } from "./Part";
import { STEP_MARK, type PartProps, type Step, type Tone } from "./parts";

// ReportView: the state of a piece of work that takes a while (a report, an
// import, a task): a status badge, a progress bar that moves with the work's
// own steps (not the clock), the steps themselves, and the finished result
// as children (KPI cards, rankings).

// A small coloured label: "Building", "Done", "Waiting for approval".
export function StatusBadge({ tone, label }: { tone: Tone; label: string }) {
  return <span className={`sr-badge sr-badge-${tone}`}>{label}</span>;
}

export interface ReportViewProps extends Omit<PartProps, "currency"> {
  // 0 to 1. Left out, no bar is drawn (a result with nothing in progress).
  fraction?: number;
  steps?: Step[];
  tone: Tone;
  badge?: string;
  // What is happening now, or why it stopped; read out as it changes.
  outcome?: string;
  children?: ReactNode;
}

export function ReportView({ title, subtitle, fraction, steps, tone, badge, outcome, children }: ReportViewProps) {
  const percent = fraction === undefined ? null : Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <PartFrame title={title} subtitle={subtitle} className="sr-report">
      {badge && <StatusBadge tone={tone} label={badge} />}
      {percent !== null && (
        <div
          className={`sr-meter sr-report-meter${tone === "stopped" ? " sr-meter-stopped" : ""}`}
          role="progressbar"
          aria-label="Progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div className="sr-meter-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
      {steps && steps.length > 0 && (
        <ol className="sr-steps">
          {steps.map((s) => (
            <li key={s.label} className={`sr-step sr-step-${s.state}`}>
              <span className="sr-step-mark" aria-hidden="true">
                {STEP_MARK[s.state]}
              </span>
              {s.label}
            </li>
          ))}
        </ol>
      )}
      {outcome && (
        <p className={tone === "stopped" ? "sr-error" : "sr-muted"} aria-live="polite">
          {outcome}
        </p>
      )}
      {children}
    </PartFrame>
  );
}
