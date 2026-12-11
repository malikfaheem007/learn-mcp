import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import "./order-form.css";
import { formatAmount } from "../shared/format";
import {
  createdOrderNote,
  earliestDate,
  estimateTotal,
  initialDraft,
  orderArguments,
  readCreatedOrder,
  readOrderForm,
  type CreatedOrder,
  type Draft,
  type OrderFormData,
} from "../shared/order-form";
import { Status } from "../shared/Status";
import { resultText, useStockroomApp } from "../shared/useStockroomApp";

// OrderForm: the screen for open_order_form (src/sales-tools.ts). The person
// picks the customer, products and quantities, then presses Create order.
//
// How the widget calls a tool back: app.callServerTool sends create_order to
// the host, and the host sends it to this server as the signed-in user, with
// that user's own token. So the order is created for the user's own company,
// with every server check (the customer and products must be the company's,
// prices come from the database), exactly as if the model had called it.
// The widget never talks to the server directly and never holds a token.
//
// After it succeeds, app.updateModelContext tells the model quietly what was
// created, so it can answer a follow-up and won't create the order again.

type Phase = { name: "editing" } | { name: "sending" } | { name: "created"; order: CreatedOrder };

function OrderForm() {
  const state = useStockroomApp("Stockroom OrderForm");
  const { app, result } = state;
  const form = result && !result.isError ? readOrderForm(result.structuredContent) : null;

  const [draft, setDraft] = useState<Draft | null>(null);
  const [phase, setPhase] = useState<Phase>({ name: "editing" });
  const [problem, setProblem] = useState<string | null>(null);

  // A new open_order_form result starts a fresh form, with what the model
  // filled in.
  useEffect(() => {
    const fresh = result && !result.isError ? readOrderForm(result.structuredContent) : null;
    setDraft(fresh ? initialDraft(fresh) : null);
    setPhase({ name: "editing" });
    setProblem(null);
  }, [result]);

  async function submit() {
    if (!app || !form || !draft || phase.name !== "editing") return;
    const checked = orderArguments(draft, form);
    if (!checked.ok) {
      setProblem(checked.problem);
      return;
    }
    setProblem(null);
    // While sending, the button is disabled: create_order isn't idempotent,
    // so a second press would record a second order.
    setPhase({ name: "sending" });
    try {
      const created = await app.callServerTool({ name: "create_order", arguments: checked.args });
      const order = created.isError ? null : readCreatedOrder(created.structuredContent);
      if (!order) {
        // The server's recoverable error, written for the user.
        setProblem(resultText(created) || "The order couldn't be created. Nothing was saved; try again.");
        setPhase({ name: "editing" });
        return;
      }
      setPhase({ name: "created", order });
      await app.updateModelContext({ content: [{ type: "text", text: createdOrderNote(order) }] }).catch(() => {
        // The order is saved either way; only the model's note failed.
      });
    } catch {
      // The host refused or lost the call. The order may or may not have
      // been saved, so say how to check rather than inviting a second try.
      setProblem("The order may not have been sent. Before trying again, ask in the chat to list today's orders, so it isn't recorded twice.");
      setPhase({ name: "editing" });
    }
  }

  // After an order is saved: an empty form for the next one (not the model's
  // prefill again, which was for the order just created).
  function enterAnother() {
    if (!form) return;
    setDraft(initialDraft({ ...form, prefill: { customer_id: null, lines: [] } }));
    setProblem(null);
    setPhase({ name: "editing" });
  }

  return (
    <main className="sr-widget">
      <h1 className="sr-heading">New order</h1>
      <Status state={state} waiting="Loading the order form…" />
      {form && draft && phase.name === "created" && <Created order={phase.order} onAnother={enterAnother} />}
      {form && draft && phase.name !== "created" && (
        <Editor form={form} draft={draft} setDraft={setDraft} sending={phase.name === "sending"} problem={problem} onSubmit={submit} canSend={!!app} />
      )}
    </main>
  );
}

function Editor(props: {
  form: OrderFormData;
  draft: Draft;
  setDraft: (d: Draft) => void;
  sending: boolean;
  problem: string | null;
  canSend: boolean;
  onSubmit: () => void;
}) {
  const { form, draft, setDraft, sending, problem } = props;
  if (form.customers.length === 0 || form.products.length === 0) {
    return <p className="sr-muted">Your company has no customers or no products yet, so there is nothing to put on an order.</p>;
  }
  const setLine = (i: number, change: Partial<Draft["lines"][number]>) =>
    setDraft({ ...draft, lines: draft.lines.map((l, j) => (j === i ? { ...l, ...change } : l)) });
  const total = estimateTotal(draft, form);

  return (
    <form
      className="of-form"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSubmit();
      }}
    >
      <fieldset disabled={sending} className="of-fieldset">
        <div className="of-row">
          <label className="of-field">
            <span>Customer</span>
            <select value={draft.customer_id} onChange={(e) => setDraft({ ...draft, customer_id: e.target.value })}>
              <option value="">Choose a customer…</option>
              {form.customers.map((c) => (
                <option key={c.customer_id} value={String(c.customer_id)}>
                  {c.name} ({c.city})
                </option>
              ))}
            </select>
          </label>
          <label className="of-field of-date">
            <span>Date</span>
            <input
              type="date"
              value={draft.order_date}
              min={earliestDate(form)}
              max={form.today}
              onChange={(e) => setDraft({ ...draft, order_date: e.target.value })}
            />
          </label>
        </div>

        <table className="of-lines">
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col" className="of-qty">
                Quantity
              </th>
              <th scope="col">
                <span className="of-visually-hidden">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {draft.lines.map((line, i) => (
              <tr key={i}>
                <td>
                  <select aria-label={`Product on line ${i + 1}`} value={line.product_id} onChange={(e) => setLine(i, { product_id: e.target.value })}>
                    <option value="">Choose a product…</option>
                    {form.products.map((p) => (
                      <option key={p.product_id} value={String(p.product_id)}>
                        {p.name} · {formatAmount(p.list_price)}
                      </option>
                    ))}
                  </select>
                </td>
                <td className="of-qty">
                  <input
                    aria-label={`Quantity on line ${i + 1}`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={form.limits.max_quantity}
                    step={1}
                    value={line.quantity}
                    onChange={(e) => setLine(i, { quantity: e.target.value })}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="sr-button of-remove"
                    aria-label={`Remove line ${i + 1}`}
                    disabled={draft.lines.length === 1}
                    onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, j) => j !== i) })}
                  >
                    ×
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="of-actions">
          <button
            type="button"
            className="sr-button"
            disabled={draft.lines.length >= form.limits.max_lines}
            onClick={() => setDraft({ ...draft, lines: [...draft.lines, { product_id: "", quantity: "1" }] })}
          >
            Add line
          </button>
          <span className="of-total">
            Estimated total <strong>{formatAmount(total)}</strong>
          </span>
        </div>
        <p className="sr-muted of-note">
          Prices are today's list prices; the server sets the final price when it saves the order.
          {form.truncated && " Only the first 200 customers and products are listed."}
        </p>

        {problem && (
          <p className="sr-error" role="alert">
            {problem}
          </p>
        )}

        <button type="submit" className="sr-button of-submit" disabled={sending || !props.canSend}>
          {sending ? "Creating the order…" : "Create order"}
        </button>
      </fieldset>
    </form>
  );
}

function Created({ order, onAnother }: { order: CreatedOrder; onAnother: () => void }) {
  return (
    <section className="of-created" aria-live="polite">
      <p>
        <strong>Order {order.order_no} created</strong> for {order.customer} ({order.city}) on {order.order_date}.
      </p>
      <ul className="of-created-lines">
        {order.lines.map((l, i) => (
          <li key={i}>
            {l.quantity} × {l.product} at {formatAmount(l.unit_price)} = {formatAmount(l.line_total)}
          </li>
        ))}
      </ul>
      <p>
        {order.units} units, total <strong>{formatAmount(order.order_total)}</strong>
      </p>
      <button type="button" className="sr-button" onClick={onAnother}>
        Enter another order
      </button>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
