import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { importProgress, readImport, type ImportView } from "../shared/dashboard";
import { DataTable, KpiCard, KpiRow, ReportView, WidgetShell, formatValue, type Column } from "../shared/ui";
import { resultText, useStockroomApp } from "../shared/useStockroomApp";

// ImportStatus: the screen for get_import_status (src/import-tools.ts). A
// ReportView from the widget library (badge, progress, what is happening),
// KPI cards for the counts, and a table of why rows failed.
//
// While the import runs, Check again calls get_import_status for the same
// import_id through the host (app.callServerTool), as the signed-in user with
// their own token: it is a read-only tool, and the server shows only imports
// that user started. It asks only when pressed, never on a timer, so an
// import left running doesn't keep the chat busy.

type Failure = ImportView["failures"][number];

const FAILURE_COLUMNS: Column<Failure>[] = [
  { key: "reason", header: "Why the rows failed", cell: (f) => f.reason },
  { key: "rows", header: "Rows", cell: (f) => formatValue(f.rows, "count"), align: "end" },
  { key: "numbers", header: "Row numbers", cell: (f) => f.rowNumbers },
];

function ImportStatus() {
  const state = useStockroomApp("Stockroom ImportStatus");
  const { app, result } = state;
  const [view, setView] = useState<ImportView | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new tool result starts afresh.
  useEffect(() => {
    setView(result && !result.isError ? readImport(result.structuredContent) : null);
    setProblem(null);
  }, [result]);

  async function checkAgain() {
    if (!app || !view || checking) return;
    setChecking(true);
    setProblem(null);
    try {
      const answer = await app.callServerTool({ name: "get_import_status", arguments: { import_id: view.importId } });
      const fresh = answer.isError ? null : readImport(answer.structuredContent);
      if (fresh) setView(fresh);
      else setProblem(resultText(answer) || "The import's progress couldn't be read. Try again, or ask in the chat.");
    } catch {
      setProblem("The import's progress couldn't be checked just now. Try again, or ask in the chat.");
    } finally {
      setChecking(false);
    }
  }

  const progress = view ? importProgress(view) : null;
  return (
    <WidgetShell title="Order import" state={state} waiting="Checking the import…">
      {view && progress && (
        <ReportView tone={progress.tone} badge={progress.badge} fraction={progress.fraction} outcome={progress.outcome}>
          <KpiRow>
            <KpiCard label="Orders in the file" value={view.total} format="count" />
            <KpiCard label="Saved" value={view.saved} format="count" />
            <KpiCard label="Failed" value={view.failed} format="count" />
            <KpiCard label="Still to do" value={view.remaining} format="count" />
          </KpiRow>
          {view.failures.length > 0 && (
            <DataTable
              title="Failed rows"
              subtitle={
                view.otherFailedRows > 0
                  ? `And ${view.otherFailedRows} more row(s), for other reasons.`
                  : "Row numbers as in the spreadsheet, where the header is row 1."
              }
              columns={FAILURE_COLUMNS}
              rows={view.failures}
              rowKey={(f) => f.key}
              caption="Why rows failed, how many, and their row numbers"
            />
          )}
          {problem && <p className="sr-error">{problem}</p>}
          {view.status === "in_progress" && (
            <div className="sr-table-footer">
              <button type="button" className="sr-button" onClick={checkAgain} disabled={checking || !app}>
                {checking ? "Checking…" : "Check again"}
              </button>
            </div>
          )}
        </ReportView>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ImportStatus />
  </StrictMode>,
);
