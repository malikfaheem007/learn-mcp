import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { confirmationArg, ConfirmationNeeded, confirmFirst } from "./confirm";
import { forTenant } from "./db";
import { describeImport, importStatus } from "./import-status";
import { MemberError, requireAdmin } from "./members";
import {
  beginImport,
  fingerprint,
  IMPORT_COLUMNS,
  ImportFileError,
  MAX_IMPORT_BYTES,
  MAX_IMPORT_ROWS,
  messagesFor,
  readImportFile,
  stopImport,
} from "./order-imports";
import { envelopeOf, type TenantContext } from "./tenant";
import { inSpan } from "./observability";
import { logFailure, toolError } from "./tool-result";
import { allowanceOf, chargeWork } from "./billing";
import { limitMessage } from "./company-usage";
import { isLargeShare, shareSentence } from "./usage-gate";
import { checkWriteLimit } from "./user-state";
import { WIDGETS } from "./widgets";

// The bulk import tools (step 12). bulk_import_orders is the queue's
// PRODUCER: it checks the file, records the import, puts the rows on the queue
// and answers straight away. The orders are saved later, in the background, by
// the same Worker's queue consumer. get_import_status says how far it is.

const DATABASE_ERROR =
  "The import couldn't be started just now, and nothing was imported. Make the same call again in a moment; if it keeps failing, tell the user imports are unavailable right now.";

export function registerImportTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Import orders from a CSV file",
      description:
        `Admins only. Imports many past orders at once from CSV text. It answers straight away with an import_id, while the orders are saved in the background: when it returns, they are NOT saved yet, so don't say they are. Use get_import_status with the import_id to see how many rows were saved and why any failed. ` +
        `The first row must be the header: ${IMPORT_COLUMNS.join(",")}. Each row under it becomes ONE order for ONE product: order_date as YYYY-MM-DD, customer_email of a customer your company already has, product by its exact catalog name, quantity as a whole number, and unit_price as charged on that order, in your company's currency. Customers and products are never created: a row that names an unknown one fails, and the others still import. ` +
        `Pass the user's file exactly as they gave it: don't correct, reorder, shorten or invent rows. At most ${MAX_IMPORT_ROWS} orders and ${MAX_IMPORT_BYTES / 1000} KB per call. Imported orders can't be undone here, so the user confirms the import themselves: their app shows a form asking them to type the number of orders in the file, or, if it can't show forms, the first call returns a confirmation token and imports nothing until you call again with it. ` +
        `Sending the same file again is safe: it continues the same import and never saves an order twice. For one or a few orders typed in the chat, use create_order instead.`,
      inputSchema: z.strictObject({
        csv: z
          .string()
          .min(1)
          // The real limit is in bytes and is checked again below. A file of more
          // characters than that is over it in bytes too, so the schema can
          // refuse it before anything reads it (step 16).
          .max(
            MAX_IMPORT_BYTES,
            `The file is over ${MAX_IMPORT_BYTES / 1000} KB, the most one import can take. Split it into smaller files, each with the header row, and import them one at a time.`,
          )
          .describe("The whole CSV file as text, header row first."),
        confirmation: confirmationArg,
      }),
      outputSchema: z.object({
        import_id: z.string().optional().describe("Pass this to get_import_status. Missing while the import waits for confirmation."),
        status: z
          .enum(["started", "resumed", "already_imported", "confirmation_needed"])
          .describe("started: a new import. resumed: this file's unfinished import was picked up again. already_imported: this file was imported before, so nothing was sent. confirmation_needed: nothing was sent; the user must confirm first."),
        total_rows: z.number().describe("Orders in the file, not counting the header."),
        batches: z.number().describe("How many batches were sent to the background queue."),
        confirmation: ConfirmationNeeded,
      }),
      // It adds orders and changes or removes none: not destructive. The same
      // file again leads to the same import: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ csv, confirmation }, extra) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "bulk_import_orders");
      if (limited) return limited;
      try {
        requireAdmin(ctx, "import orders in bulk");
        const rows = readImportFile(csv);
        const sha = await fingerprint(rows);

        // The plan (step 20): one imported row per row. No room: refused
        // before the user is asked anything.
        const allowance = await allowanceOf(ctx, "import_rows");
        if (rows.length > allowance.left) return toolError(limitMessage(ctx, "import_rows", allowance, rows.length));
        // A large share of the month's rows is said in the same confirmation.
        const share = isLargeShare(rows.length, allowance) ? ` ${shareSentence("import_rows", rows.length, allowance)}` : "";

        // The file is checked; now the user confirms it themselves (step 16),
        // by typing how many orders it has, which shows they saw the count.
        const count = rows.length === 1 ? "1 order" : `${rows.length} orders`;
        const gate = await confirmFirst(extra, ctx, confirmation, {
          tool: "bulk_import_orders",
          what: `Import ${count} from this file into your company's sales data. Imported orders can't be removed here.${share}`,
          word: String(rows.length),
          preview: { status: "confirmation_needed", total_rows: rows.length, batches: 0 },
        });
        if (!gate.go) return gate.result;

        // Counted in one step, so two imports at once can't both take the
        // last of the month's rows.
        const charged = await chargeWork(ctx, "import_rows", rows.length);
        if (!charged.ok) return toolError(limitMessage(ctx, "import_rows", charged.spend, rows.length));

        // The import is recorded, and committed, BEFORE anything is sent, so
        // the consumer always finds the import a message belongs to.
        const begun = await forTenant(ctx, (db) => beginImport(db, ctx.orgId, ctx.userId, sha, rows.length), { write: true }).catch(async (error: unknown) => {
          await charged.refund();
          throw error;
        });
        // Only a newly started import uses the plan: the same file again,
        // another admin's import or picking up an unfinished one doesn't.
        if (begun.kind !== "started") await charged.refund();
        if (begun.kind === "someone_else") {
          return toolError(
            "Another admin of your company has already imported this same file, or is importing it now, so nothing was sent. Tell the user to check with their colleagues. If some rows are still missing, import only those, in a new file.",
          );
        }
        const result = { import_id: begun.importId, total_rows: rows.length };
        const orders = rows.length === 1 ? "1 order" : `${rows.length} orders`;
        if (begun.kind === "already_imported") {
          return {
            content: [{ type: "text", text: `This file was already imported (import ${begun.importId}), so nothing was sent again. get_import_status shows how it went. If some rows failed, fix them and import only those rows, in a new file.` }],
            structuredContent: { ...result, status: begun.kind, batches: 0 },
          };
        }

        const messages = messagesFor(envelopeOf(ctx), begun.importId, rows, allowance.plan);
        try {
          await inSpan("queue.send", { queue: "order-imports", org: ctx.orgId, messages: messages.length }, () =>
            env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body }))),
          );
        } catch (error) {
          logFailure("bulk_import_orders send", error);
          // Stopped, so get_import_status doesn't show it as running. If even
          // this fails, sending the file again still picks the import up.
          // Nothing was imported, so nothing is counted.
          if (begun.kind === "started") await charged.refund();
          await forTenant(ctx, (db) => stopImport(db, ctx.orgId, begun.importId, ctx.userId, "failed", "The rows couldn't be put on the background queue. Send the same file again to continue."), {
            write: true,
          }).catch((e) => logFailure("bulk_import_orders stop", e));
          return toolError(
            "The background queue didn't accept the rows, so the import was stopped. Send the same file again in a minute: it continues this import and saves no order twice. If it keeps failing, tell the user imports are unavailable right now.",
          );
        }

        const verb = begun.kind === "resumed" ? "Picked up the unfinished import of this file" : "Import started";
        return {
          content: [{ type: "text", text: `${verb}: ${orders} sent in ${messages.length} batch(es), import ID ${begun.importId}. They are being saved in the background and are not all saved yet. Use get_import_status with this ID in a few seconds to see the progress and any rows that failed.` }],
          structuredContent: { ...result, status: begun.kind, batches: messages.length },
        };
      } catch (error) {
        if (error instanceof MemberError || error instanceof ImportFileError) return toolError(error.message);
        logFailure("bulk_import_orders", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // Shown in the ImportStatus widget (step 19, src/widgets.ts), whose Check
  // again button calls this same read-only tool, as the signed-in user.
  registerAppTool(
    server,
    "get_import_status",
    {
      title: "Check on an order import (status screen)",
      description:
        "Shows how far an import started with bulk_import_orders is, on a status screen in the chat: how many orders were saved, how many rows failed and why, how many are still to do, and whether it is finished. Use it after starting an import, and whenever the user asks if their import is done. It shows only imports the signed-in user started. " +
        "If status is in_progress, tell the user the numbers so far and wait about 15 seconds before checking again; after a few checks, stop and offer to look later. When it is finished, report the saved and failed counts and the reasons. Failed rows are grouped by reason with a few row numbers each, so say how many there are rather than guessing the rest. It changes nothing.",
      inputSchema: z.strictObject({
        import_id: z.uuid().optional().describe("The import_id from bulk_import_orders. Leave it out for the user's latest import."),
      }),
      outputSchema: z.object({
        import_id: z.string(),
        status: z
          .enum(["in_progress", "finished", "refused", "failed"])
          .describe("in_progress: rows are still being saved. finished: every row was saved or has failed. refused or failed: the import was stopped before all rows were done; stopped_because says why."),
        finished: z.boolean().describe("True once every row was saved or has failed."),
        started_at: z.string(),
        total_rows: z.number().describe("Orders in the file, not counting the header."),
        saved: z.number(),
        failed: z.number(),
        remaining: z.number().describe("Rows neither saved nor failed yet."),
        stopped_because: z.string().nullable(),
        stalled: z.boolean().describe("True if it should still be running but nothing has happened for over an hour. Sending the same file again continues it."),
        failures: z
          .array(z.object({ reason: z.string(), rows: z.number().describe("How many rows failed for this reason."), row_numbers: z.array(z.number()).describe("The first few of them, as numbered in the spreadsheet (the header is row 1).") }))
          .describe("The most common reasons first."),
        other_failed_rows: z.number().describe("Failed rows whose reasons aren't in the list."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.importStatus.uri } },
    },
    // Not only for admins: someone demoted while their import ran may still
    // see why it stopped.
    async ({ import_id }) => {
      try {
        const status = await forTenant(ctx, (db) => importStatus(db, ctx.orgId, ctx.userId, import_id ?? null));
        if (!status) {
          return toolError(
            import_id
              ? "You have no import with this ID in this company. Check the import_id, or leave it out to see your latest import. Imports started by colleagues aren't shown."
              : "You haven't started any imports in this company. An admin can start one with bulk_import_orders.",
          );
        }
        return { content: [{ type: "text", text: describeImport(status) }], structuredContent: status };
      } catch (error) {
        logFailure("get_import_status", error);
        return toolError("The import's progress couldn't be read just now. The import itself isn't affected. Make the same call again in a moment.");
      }
    },
  );
}
