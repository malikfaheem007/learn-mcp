import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import "./task-status.css";
import { formatAmount, formatCount } from "../shared/format";
import {
  GIVE_UP_AFTER_MS,
  isBuilt,
  isWorking,
  outcomeText,
  periodText,
  pollEvery,
  progressOf,
  rankedText,
  readPeriod,
  readReportStatus,
  readStart,
  type Period,
  type Ranked,
  type ReportView,
  type Start,
} from "../shared/report";
import { monthLabel } from "../shared/sales";
import { Status } from "../shared/Status";
import { resultText, useStockroomApp } from "../shared/useStockroomApp";
import type { App } from "@modelcontextprotocol/ext-apps/react";

// TaskStatus: the screen for generate_sales_report (src/report-tasks.ts). It
// shows the report's progress while the Workflow builds it, then the finished
// report.
//
// How it follows the report: every few seconds it calls get_report_status
// with the report's run ID, through app.callServerTool. The host sends that
// to this server as the signed-in user, with their own token, so the widget
// can only ever see that user's own report: the server looks the run ID up
// in the user's company first. It is the same status the model reads, so the
// screen and the model never disagree. It stops asking as soon as the report
// is built or has stopped, and after 10 minutes at most.
//
// Only standard MCP Apps calls (no Claude- or ChatGPT-only API), so it works
// the same whether the client follows MCP tasks (the host hands the widget
// the finished report, or the task) or not (it gets the run_id answer).
//
// What it can't do: cancel the report or answer the size question of a task.
// Those are tasks/cancel and tasks/update, which the client sends itself; a
// widget can only call tools. Without Tasks, the size question is a tool
// result, and the widget's Build it button answers it with a tool call.

type Follow = { runId: string; pollMs: number | null };

function TaskStatus() {
  const state = useStockroomApp("Stockroom TaskStatus");
  const { app, result, input } = state;
  const start: Start | null = result ? readStart(result) : null;

  // The report being followed: from the tool's result, or from Build it.
  const [follow, setFollow] = useState<Follow | null>(null);
  const [view, setView] = useState<ReportView | null>(null);
  // Why it stopped asking, if not because the report finished.
  const [paused, setPaused] = useState<string | null>(null);
  // Bumped by Check again, to start asking again.
  const [round, setRound] = useState(0);

  // A new tool result starts afresh.
  useEffect(() => {
    const fresh = result ? readStart(result) : null;
    setFollow(fresh?.kind === "follow" ? { runId: fresh.runId, pollMs: fresh.pollMs } : null);
    setView(null);
    setPaused(null);
  }, [result]);

  // Ask for the status until the report is built or stopped.
  useEffect(() => {
    if (!app || !follow) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const until = Date.now() + GIVE_UP_AFTER_MS;

    const ask = async () => {
      try {
        const answer = await app.callServerTool({ name: "get_report_status", arguments: { run_id: follow.runId } });
        if (stopped) return;
        const read = answer.isError ? null : readReportStatus(answer.structuredContent);
        if (!read) {
          // The server's own words: not found, or a recoverable error.
          setPaused(resultText(answer) || "The report's status couldn't be read.");
          return;
        }
        failures = 0;
        setView(read);
        if (!isWorking(read.status)) return;
      } catch {
        // The host refused or lost the call: try a couple more times.
        if (stopped) return;
        failures += 1;
        if (failures >= 3) {
          setPaused("The status couldn't be checked just now.");
          return;
        }
      }
      if (Date.now() > until) {
        setPaused("It is taking longer than usual.");
        return;
      }
      timer = setTimeout(ask, pollEvery(follow.pollMs));
    };
    setPaused(null);
    void ask();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [app, follow, round]);

  // The months, from the report, the size question or the model's arguments,
  // whichever is known first.
  const period: Period | null = view?.period ?? (start?.kind === "confirm" ? start.period : null) ?? readPeriod(input);

  return (
    <main className="sr-widget">
      <h1 className="sr-heading">Sales report{period ? `: ${periodText(period)}` : ""}</h1>
      <Status state={state} waiting="Starting the report…" />
      {start?.kind === "confirm" && !follow && <ConfirmSize app={app} start={start} onStarted={setFollow} />}
      {follow && !view && !paused && <p className="sr-muted">Checking the report…</p>}
      {view && <Progress view={view} />}
      {view && isBuilt(view.status) && view.summary && <Report summary={view.summary} />}
      {paused && (
        <p className="ts-paused">
          <span className="sr-muted">{paused} You can ask in the chat how the report is doing, or </span>
          <button type="button" className="sr-button" onClick={() => setRound((n) => n + 1)}>
            Check again
          </button>
        </p>
      )}
      {result && !result.isError && !start && (
        <p className="sr-muted">The report's details are in the chat's reply.</p>
      )}
    </main>
  );
}

// A report over a year, from a client without Tasks: the size, and a button
// that answers yes by calling generate_sales_report again with
// confirm_large: true. Pressing it is the user's own yes, which is what the
// tool asks for. Not pressing it starts nothing.
function ConfirmSize({ app, start, onStarted }: { app: App | null; start: Extract<Start, { kind: "confirm" }>; onStarted: (f: Follow) => void }) {
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function build() {
    if (!app || sending) return;
    setSending(true);
    setProblem(null);
    try {
      const answer = await app.callServerTool({
        name: "generate_sales_report",
        arguments: { from: start.period.from, to: start.period.to, confirm_large: true },
      });
      const next = answer.isError ? null : readStart(answer);
      if (next?.kind === "follow") onStarted({ runId: next.runId, pollMs: next.pollMs });
      else setProblem(resultText(answer) || "The report couldn't be started. Try again, or ask in the chat.");
    } catch {
      setProblem("The report couldn't be started. Try again, or ask in the chat.");
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="ts-confirm">
      <p>
        This report covers <strong>{start.months} months</strong> and <strong>{formatCount(start.orders)} orders</strong>, more than the
        usual year. Nothing has started yet.
      </p>
      <button type="button" className="sr-button" onClick={build} disabled={sending || !app}>
        {sending ? "Starting…" : "Build it"}
      </button>
      {problem && <p className="sr-error">{problem}</p>}
    </section>
  );
}

// The bar and the stages. The bar is a real progressbar for screen readers,
// and moves with the Workflow's steps, not with the clock.
function Progress({ view }: { view: ReportView }) {
  const { fraction, stages } = progressOf(view);
  const percent = Math.round(fraction * 100);
  const working = isWorking(view.status);
  const stopped = !working && !isBuilt(view.status);
  return (
    <section className="ts-progress">
      <div
        className={`ts-track${stopped ? " ts-track-stopped" : ""}`}
        role="progressbar"
        aria-label="Report progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="ts-fill" style={{ width: `${percent}%` }} />
      </div>
      <ol className="ts-stages">
        {stages.map((s) => (
          <li key={s.label} className={`ts-stage ts-${s.state}`}>
            <span className="ts-mark" aria-hidden="true">
              {{ done: "✓", now: "•", next: "", stopped: "×" }[s.state]}
            </span>
            {s.label}
          </li>
        ))}
      </ol>
      <p className={stopped ? "sr-error" : "sr-muted"} aria-live="polite">
        {outcomeText(view)}
      </p>
    </section>
  );
}

// The finished report: the same short summary get_report_status gives the
// model. The full monthly figures are in the chat's reply.
function Report({ summary }: { summary: NonNullable<ReportView["summary"]> }) {
  return (
    <section className="ts-report">
      <dl className="ts-totals">
        <div>
          <dt>Revenue</dt>
          <dd>{formatAmount(summary.revenue)}</dd>
        </div>
        <div>
          <dt>Orders</dt>
          <dd>{formatCount(summary.orders)}</dd>
        </div>
        <div>
          <dt>Units</dt>
          <dd>{formatCount(summary.units)}</dd>
        </div>
        <div>
          <dt>Customers</dt>
          <dd>{formatCount(summary.customers)}</dd>
        </div>
      </dl>
      {summary.bestMonth && (
        <p className="sr-muted">
          Best month: {monthLabel(summary.bestMonth.month)}, {formatAmount(summary.bestMonth.revenue)}
        </p>
      )}
      <div className="ts-tops">
        <Top title="Top products" rows={summary.topProducts} />
        <Top title="Top customers" rows={summary.topCustomers} />
      </div>
    </section>
  );
}

function Top({ title, rows }: { title: string; rows: Ranked[] }) {
  if (rows.length === 0) return null;
  return (
    <div>
      <h2 className="ts-subheading">{title}</h2>
      <ol className="ts-ranked">
        {rows.map((r) => (
          <li key={r.name}>
            <span>{r.name}</span>
            <span className="sr-muted">{rankedText(r)}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
