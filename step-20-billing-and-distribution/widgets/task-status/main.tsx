import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import "./task-status.css";
import { formatCount } from "../shared/format";
import {
  GIVE_UP_AFTER_MS,
  isBuilt,
  isWorking,
  outcomeText,
  periodText,
  pollEvery,
  progressOf,
  readPeriod,
  readReportStatus,
  readStart,
  type Period,
  type Ranked,
  type ReportView,
  type Start,
} from "../shared/report";
import { monthLabel } from "../shared/sales";
// The library part is ReportPanel here: ReportView is also the name of the
// report status type above.
import { BarChart, KpiCard, KpiRow, ReportView as ReportPanel, WidgetShell, formatValue, type ChartPoint, type Tone } from "../shared/ui";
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
//
// Built from the widget library: a ReportView (badge, progress, steps) and,
// once the report is built, KPI cards and two ranking BarCharts inside it.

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
    <WidgetShell title={`Sales report${period ? `: ${periodText(period)}` : ""}`} state={state} waiting="Starting the report…">
      {start?.kind === "confirm" && !follow && <ConfirmSize app={app} start={start} onStarted={setFollow} />}
      {follow && !view && !paused && <p className="sr-muted">Checking the report…</p>}
      {view && <Progress view={view} />}
      {paused && (
        <p className="ts-paused">
          <span className="sr-muted">{paused} You can ask in the chat how the report is doing, or </span>
          <button type="button" className="sr-button" onClick={() => setRound((n) => n + 1)}>
            Check again
          </button>
        </p>
      )}
      {result && !result.isError && !start && <p className="sr-muted">The report's details are in the chat's reply.</p>}
    </WidgetShell>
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
        This report covers <strong>{start.months} months</strong> and <strong>{formatCount(start.orders)} orders</strong>, more than the usual year.
        Nothing has started yet.
      </p>
      <button type="button" className="sr-button" onClick={build} disabled={sending || !app}>
        {sending ? "Starting…" : "Build it"}
      </button>
      {problem && <p className="sr-error">{problem}</p>}
    </section>
  );
}

// The badge, the bar and the stages, then the finished report. The bar
// moves with the Workflow's steps, not with the clock.
const BADGE: Record<ReportView["status"], string> = {
  building: "Building",
  awaiting_confirmation: "Waiting for your yes",
  awaiting_approval: "Built, waiting for approval",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function toneOf(view: ReportView): Tone {
  if (view.status === "awaiting_confirmation" || view.status === "awaiting_approval") return "waiting";
  if (isWorking(view.status)) return "working";
  return isBuilt(view.status) ? "done" : "stopped";
}

function Progress({ view }: { view: ReportView }) {
  const { fraction, stages } = progressOf(view);
  return (
    <ReportPanel fraction={fraction} steps={stages} tone={toneOf(view)} badge={BADGE[view.status]} outcome={outcomeText(view)}>
      {isBuilt(view.status) && view.summary && <Report summary={view.summary} />}
    </ReportPanel>
  );
}

const ranked = (rows: Ranked[]): ChartPoint[] =>
  rows.map((r, i) => ({ key: `${i}:${r.name}`, label: r.name, value: Number(r.revenue) || 0, valueText: r.revenue, share: r.share }));

// The finished report: the same short summary get_report_status gives the
// model. The full monthly figures are in the chat's reply.
function Report({ summary }: { summary: NonNullable<ReportView["summary"]> }) {
  return (
    <>
      <KpiRow>
        <KpiCard label="Revenue" value={summary.revenue} format="money" />
        <KpiCard label="Orders" value={summary.orders} format="count" />
        <KpiCard label="Units" value={summary.units} format="count" />
        <KpiCard label="Customers" value={summary.customers} format="count" />
      </KpiRow>
      {summary.bestMonth && (
        <p className="sr-muted">
          Best month: {monthLabel(summary.bestMonth.month)}, {formatValue(summary.bestMonth.revenue, "money")}
        </p>
      )}
      <div className="sr-columns">
        {summary.topProducts.length > 0 && (
          <BarChart
            title="Top products"
            points={ranked(summary.topProducts)}
            layout="rows"
            format="money"
            caption="Top products and revenue"
            labelHeader="Product"
          />
        )}
        {summary.topCustomers.length > 0 && (
          <BarChart
            title="Top customers"
            points={ranked(summary.topCustomers)}
            layout="rows"
            format="money"
            caption="Top customers and revenue"
            labelHeader="Customer"
          />
        )}
      </div>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
