import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { readDraft, type DraftLineView, type DraftView } from "../shared/dashboard";
import { formatDate } from "../shared/format";
import { DataTable, KpiCard, KpiRow, WidgetShell, formatValue, type Column } from "../shared/ui";
import { useStockroomApp } from "../shared/useStockroomApp";

// DraftCard: the screen for view_draft (src/draft-tools.ts). The draft lives
// in the user's own Durable Object; this card shows it with the widget
// library's parts (KPI cards and a table) and changes nothing. Submitting
// and clearing stay in the chat, with submit_draft and clear_draft, which the
// user confirms themselves.

const COLUMNS: Column<DraftLineView>[] = [
  { key: "product", header: "Product", cell: (l) => l.product },
  { key: "quantity", header: "Quantity", cell: (l) => formatValue(l.quantity, "count"), align: "end" },
  { key: "price", header: "List price", cell: (l) => formatValue(l.listPrice, "money"), align: "end" },
  { key: "total", header: "Line total", cell: (l) => formatValue(l.lineTotal, "money"), align: "end" },
];

function DraftCard() {
  const state = useStockroomApp("Stockroom DraftCard");
  const draft = state.result && !state.result.isError ? readDraft(state.result.structuredContent) : null;
  return (
    <WidgetShell title="Draft order" state={state} waiting="Loading your draft…">
      {draft && <Card draft={draft} />}
    </WidgetShell>
  );
}

function Card({ draft }: { draft: DraftView }) {
  if (draft.empty) return <p className="sr-muted">Your draft order is empty. Ask in the chat to start one.</p>;
  return (
    <>
      <KpiRow>
        <KpiCard label="Customer" value={draft.customer ?? "Not chosen yet"} format="text" note={draft.city ?? undefined} />
        <KpiCard label="Order date" value={draft.orderDate ? formatDate(draft.orderDate) : "The day it is submitted"} format="text" />
        {draft.estimatedTotal && <KpiCard label="Estimated total" value={draft.estimatedTotal} format="money" note="At today's list prices" />}
      </KpiRow>
      <DataTable columns={COLUMNS} rows={draft.lines} rowKey={(l) => l.key} caption="Products on the draft order" empty="No products yet." />
      {draft.problems.length > 0 ? (
        <section className="sr-part">
          <h2 className="sr-part-title">Before it can be submitted</h2>
          <ul>
            {draft.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </section>
      ) : (
        <p className="sr-muted">Ready: ask in the chat to submit it, and confirm when asked.</p>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DraftCard />
  </StrictMode>,
);
