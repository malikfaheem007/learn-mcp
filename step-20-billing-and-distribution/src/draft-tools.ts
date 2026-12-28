import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmationArg, ConfirmationNeeded, confirmFirst } from "./confirm";
import { createOrder, MAX_BACKDATE_DAYS, MAX_QUANTITY, OrderInputError, orderDateProblem, todayUtc } from "./create-order";
import { forTenant } from "./db";
import { draftDetails, draftIdsProblem, type DraftDetails } from "./draft-details";
import { announceEvents } from "./event-outbox";
import { markdownTable } from "./sales-tools";
import { envelopeOf, type TenantContext } from "./tenant";
import { AMOUNTS_RULE, dataText, logFailure, toolError } from "./tool-result";
import { checkWriteLimit, MAX_DRAFT_LINES, userStateOf, type DraftRefusal } from "./user-state";
import { WIDGETS } from "./widgets";

// The draft order tools (step 11): add_to_draft, view_draft, clear_draft and
// submit_draft. A rep builds an order over several messages; the draft lives
// in the user's own UserState Durable Object (src/user-state.ts), so it is
// there on the next message whichever copy of the Worker answers, and in any
// client the same user connects with. submit_draft turns it into a real order
// in Neon with create_order's own code.
//
// The object is reached only through userStateOf(ctx): its name comes from
// the verified company and user, never from these tools' input.

const Cell = z.union([z.string(), z.number(), z.null()]);

const DraftView = z.object({
  customer_id: z.number().nullable(),
  customer: z.string().nullable(),
  city: z.string().nullable(),
  order_date: z.string().nullable().describe("null: the order is dated the day it is submitted."),
  lines: z.array(
    z.object({
      product_id: z.number(),
      product: z.string().nullable().describe("null if the product is no longer in your company."),
      quantity: z.number(),
      list_price: z.string().nullable(),
      line_total: z.string().nullable(),
    }),
  ),
  estimated_total: z.string().nullable().describe("At today's list prices; the order takes the prices at the moment it is submitted."),
  problems: z.array(z.string()).describe("What must be fixed before submit_draft can create the order. Empty when it is ready."),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const DATABASE_ERROR = "The sales database couldn't answer just now, and the draft is unchanged. Try the same call again in a moment.";

// What each refusal from the object means for the user, and what to do next.
const REFUSED: Record<DraftRefusal, string> = {
  submitting: "This draft is being submitted right now. Wait a moment, then check list_orders and view_draft before changing it.",
  too_many_lines: `A draft can hold at most ${MAX_DRAFT_LINES} products. Take some off (quantity 0), or submit this one and start another.`,
  empty: "The draft has no products yet. Add them with add_to_draft first.",
  no_customer: "The draft has no customer yet. Add one with add_to_draft (customer_id) first.",
};

// The draft as text every client shows, even one that ignores
// structuredContent.
function describeDraft(view: DraftDetails): string {
  if (view.lines.length === 0 && view.customer_id === null) return "Your draft order is empty.";
  const who = view.customer ? `${dataText(view.customer)} (${dataText(view.city)})` : view.customer_id === null ? "no customer yet" : `customer ${view.customer_id} (not found)`;
  const when = view.order_date ?? "the day it is submitted";
  const parts = [`Draft order for ${who}, dated ${when}: ${view.lines.length} line(s)` + (view.estimated_total ? `, about ${view.estimated_total} at today's list prices.` : ".")];
  if (view.lines.length > 0) {
    parts.push(markdownTable(["product_id", "product", "quantity", "list_price", "line_total"], view.lines.map((l) => ({ ...l }))));
  }
  parts.push(view.problems.length > 0 ? `Before it can be submitted: ${view.problems.join(" ")}` : "It is ready: submit_draft creates the order, after the user confirms it.");
  return parts.join("\n\n");
}

export function registerDraftTools(server: McpServer, ctx: TenantContext): void {
  // ---------------------------------------------------------- add_to_draft

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description: `Builds your draft order, which is kept between messages until it is submitted: sets the customer, the order date and how many of each product. Use it when the user puts an order together over several messages ("start an order for Quetta Grocers", "add 10 of the basmati", "make that 12", "drop the oil"). A line SETS that product's quantity (it doesn't add to it); quantity 0 takes the product off. Fields you leave out stay as they are. It records no sale: only submit_draft creates the order, and a draft nobody changes for 24 hours is deleted. It returns the whole draft with today's list prices. Look up customer_id with get_sales_summary (group_by customer) or list_orders, and product_id with find_products or get_sales_summary (group_by product). If the user gives every detail in one message, use create_order instead; if they want to fill in a form, use open_order_form. ${AMOUNTS_RULE}`,
      inputSchema: z
        .strictObject({
          customer_id: z.int().positive().optional().describe("The customer buying."),
          order_date: z.iso
            .date()
            .nullable()
            .optional()
            .describe(`The sale's date, YYYY-MM-DD: today or up to ${MAX_BACKDATE_DAYS} days back. null dates the order the day it is submitted.`),
          lines: z
            .array(
              z.strictObject({
                product_id: z.int().positive().describe("The product."),
                quantity: z.int().min(0).max(MAX_QUANTITY).describe(`The quantity to set, 1 to ${MAX_QUANTITY}; 0 takes the product off the draft.`),
              }),
            )
            .min(1)
            .max(MAX_DRAFT_LINES)
            .optional()
            .describe("Products to set, each at most once."),
        })
        .refine((change) => Object.keys(change).length > 0, "Give at least one of customer_id, order_date or lines."),
      outputSchema: DraftView,
      // Changes the draft, but the same call twice leaves the same draft
      // (quantities are set, not added), so a retry is safe.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "add_to_draft");
      if (limited) return limited;
      const lines = change.lines ?? [];
      const seen = new Set<number>();
      const repeated = lines.map((l) => l.product_id).filter((id) => seen.has(id) || !seen.add(id));
      if (repeated.length > 0) {
        return toolError(`Product ${[...new Set(repeated)].join(", ")} appears more than once. Give each product once, with its total quantity.`);
      }
      if (change.order_date) {
        const problem = orderDateProblem(change.order_date);
        if (problem) return toolError(problem);
      }
      try {
        // First: are the new customer and products really this company's?
        const problem = await forTenant(ctx, (db) => draftIdsProblem(db, ctx.orgId, change.customer_id, lines));
        if (problem) return toolError(problem);

        const result = await userStateOf(ctx).setDraft(change);
        if (!result.ok) return toolError(REFUSED[result.reason]);

        const view = await forTenant(ctx, (db) => draftDetails(db, ctx.orgId, result.draft));
        return { content: [{ type: "text", text: describeDraft(view) }], structuredContent: { ...view } };
      } catch (error) {
        logFailure("add_to_draft", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // ------------------------------------------------------------ view_draft

  // Shown in the DraftCard widget (step 19, src/widgets.ts). The card only
  // shows the draft: submitting and clearing stay with submit_draft and
  // clear_draft, which the user confirms.
  registerAppTool(
    server,
    "view_draft",
    {
      title: "View the draft order (card)",
      description: `Shows your draft order as a draft card in the chat: its customer, date and products with today's list prices and an estimated total, and anything that must be fixed before it can be submitted. Use it when the user asks what is in their order so far, and to show them the draft before submit_draft. The card only shows the draft; changes go through add_to_draft. ${AMOUNTS_RULE}`,
      inputSchema: z.strictObject({}),
      outputSchema: DraftView,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.draftCard.uri } },
    },
    async () => {
      try {
        const draft = await userStateOf(ctx).getDraft();
        const view = await forTenant(ctx, (db) => draftDetails(db, ctx.orgId, draft));
        return { content: [{ type: "text", text: describeDraft(view) }], structuredContent: { ...view } };
      } catch (error) {
        logFailure("view_draft", error);
        return toolError("The draft couldn't be read just now. Try again in a moment.");
      }
    },
  );

  // ----------------------------------------------------------- clear_draft

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Deletes your draft order: its customer, date and every product. Nothing that is already an order is touched. Use it when the user wants to throw the draft away or start again. The draft can't be brought back, so the user confirms it themselves: their app shows a form asking them to type CLEAR, or, if it can't show forms, the first call returns a confirmation token and clears nothing until you call again with it. An empty draft needs no confirmation.",
      inputSchema: z.strictObject({ confirmation: confirmationArg }),
      outputSchema: z.object({ cleared: z.boolean(), confirmation: ConfirmationNeeded }),
      // Deletes the draft (destructive), and clearing twice ends the same way.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation }, extra) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "clear_draft");
      if (limited) return limited;
      try {
        // Only a draft with something in it is worth asking about (step 16).
        const draft = await userStateOf(ctx).getDraft();
        if (draft.customer_id !== null || draft.order_date !== null || draft.lines.length > 0) {
          const products = draft.lines.length === 1 ? "1 product" : `${draft.lines.length} products`;
          const gate = await confirmFirst(extra, ctx, confirmation, {
            tool: "clear_draft",
            what: `Delete your draft order (${products}${draft.order_date ? `, dated ${draft.order_date}` : ""}).`,
            word: "CLEAR",
            preview: { cleared: false },
          });
          if (!gate.go) return gate.result;
        }
        const result = await userStateOf(ctx).clearDraft();
        if (!result.ok) return toolError(REFUSED[result.reason]);
        return { content: [{ type: "text", text: "Your draft order is cleared." }], structuredContent: { cleared: true } };
      } catch (error) {
        logFailure("clear_draft", error);
        return toolError("The draft couldn't be cleared just now. Try again in a moment.");
      }
    },
  );

  // ---------------------------------------------------------- submit_draft

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft as an order",
      description: `Creates a real sales order from your draft order, at each product's list price at this moment, and then clears the draft. Show the user the draft (view_draft) and get their clear go-ahead first, because it records a sale. The draft is cleared only after the order is saved; if saving fails, the draft is kept as it was. If it fails with "couldn't be saved", check list_orders for the order before trying again, so it isn't recorded twice. ${AMOUNTS_RULE}`,
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(z.record(z.string(), Cell)).describe("Each line: product, quantity, unit_price (the list price copied at sale time) and line_total."),
        units: z.number(),
        order_total: z.string(),
        draft_cleared: z.boolean().describe("False only if the order was saved but the draft couldn't be cleared: then call clear_draft, never submit_draft again."),
      }),
      // Every successful call creates an order (not idempotent); it changes
      // no existing order (not destructive).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "submit_draft");
      if (limited) return limited;
      const state = userStateOf(ctx);
      let held;
      try {
        held = await state.beginSubmit();
      } catch (error) {
        logFailure("submit_draft", error);
        return toolError("The draft couldn't be read just now, and no order was created. Try again in a moment.");
      }
      if (!held.ok) return toolError(REFUSED[held.reason]);
      const { draft } = held;

      // The draft may be days old: its date must still be allowed today.
      const date = draft.order_date ?? todayUtc();
      const dateProblem = orderDateProblem(date);
      if (dateProblem) {
        await state.abortSubmit(draft.version).catch((e) => logFailure("submit_draft abort", e));
        return toolError(`${dateProblem} Change it with add_to_draft (order_date), or set it to null for today, then submit again.`);
      }

      let order;
      try {
        order = await forTenant(
          ctx,
          (db) => createOrder(db, ctx.orgId, { customer_id: draft.customer_id!, order_date: date, lines: draft.lines }, ctx),
          { write: true },
        );
        // Committed: now tell the event queue (never fails the call).
        await announceEvents(envelopeOf(ctx));
      } catch (error) {
        // Nothing was saved (createOrder is one transaction): keep the draft.
        await state.abortSubmit(draft.version).catch((e) => logFailure("submit_draft abort", e));
        if (error instanceof OrderInputError) {
          return toolError(`${error.message} The draft is unchanged: fix it with add_to_draft (quantity 0 takes a product off), then submit again.`);
        }
        logFailure("submit_draft", error);
        return toolError("The order couldn't be saved just now, and nothing was recorded; the draft is unchanged. Check list_orders to confirm, then try again in a moment.");
      }

      // The order is saved. Clearing the draft can only fail if the object
      // can't be reached; then say so plainly, so nobody submits it again.
      let cleared = false;
      try {
        cleared = await state.finishSubmit(draft.version);
      } catch (error) {
        logFailure("submit_draft finish", error);
      }
      const after = cleared
        ? "The draft is cleared."
        : `The draft could NOT be cleared. Don't submit it again (order ${order.order_no} is saved); call clear_draft.`;
      const text =
        `Created order ${order.order_no} for ${dataText(order.customer)} (${dataText(order.city)}) on ${order.order_date}: ` +
        `${order.lines.length} line(s), ${order.units} units, total ${order.order_total}. ${after}\n\n` +
        markdownTable(["product", "quantity", "unit_price", "line_total"], order.lines);
      return { content: [{ type: "text", text }], structuredContent: { ...order, draft_cleared: cleared } };
    },
  );
}
