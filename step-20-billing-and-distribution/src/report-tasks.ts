import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { CLIENT_CAPABILITIES_META_KEY, ProtocolError, ProtocolErrorCode, type CallToolResult, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { findTaskReport, isWorking, periodOf, RUN_REASONS, statusOf, summaryLines, type ReportRow, type RunState } from "./report-status";
import { runState, startRun, type Started } from "./report-tools";
import { CONFIRM_EVENT, REPORT_REASONS, type ConfirmationEvent } from "./report-workflow";
import {
  cancelReport,
  CONFIRM_ABOVE_MONTHS,
  MAX_MONTHS,
  MAX_ORDERS,
  Month,
  monthCount,
  needsConfirmation,
  Period,
  periodLabel,
  periodScope,
  type ReportSummary,
} from "./sales-report";
import { envelopeOf, type TenantContext } from "./tenant";
import { inSpan } from "./observability";
import { logFailure, toolError } from "./tool-result";
import { WIDGETS } from "./widgets";
import { gateWork } from "./usage-gate";
import { confirmationArg } from "./confirm";
import { checkReadLimit, checkWriteLimit } from "./user-state";

// generate_sales_report as an MCP task (step 14): the Tasks extension,
// io.modelcontextprotocol/tasks (https://modelcontextprotocol.io/extensions/tasks/overview).
//
// The work is step 13's Workflow, unchanged in how it runs. This file only
// gives it the standard MCP face:
//   - generate_sales_report starts the run and, for a client that declared the
//     Tasks extension on this request, answers at once with a task instead of
//     a result: resultType "task", the task's ID and its status.
//   - tasks/get reads the task: working, then completed with the saved report
//     as its result (or failed, or cancelled). A report longer than 12 months
//     first goes to input_required, with a form asking its starter to confirm
//     its size.
//   - tasks/update carries the starter's answer to the run, as an event.
//   - tasks/cancel cancels the report and terminates its run.
// For any other client the same tool answers like start_sales_report, with a
// run_id for get_report_status. That is the fallback: the step 13 tools keep
// working, and nothing here depends on the client supporting Tasks.
//
// One ID for everything. The task ID is the report's ID in Neon, which is the
// Workflow run's ID too. It is a random UUID (gen_random_uuid, 122 random
// bits), so it can't be guessed. And every task request looks the task up in
// Neon first, in the caller's own company and for the caller's own user, so
// another company's task ID gets exactly the answer an unknown ID gets.
//
// Our SDK (@modelcontextprotocol/server 2.4) has no ready-made Tasks support:
// it lets a server register tasks/get with its own schemas, and passes a
// tools/call result with resultType "task" through untouched. So the protocol
// shapes are written here, from the extension's documentation.

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// How long a task is kept, from when it starts: a week, as long as a built
// report waits for an admin (APPROVAL_WAIT in src/report-workflow.ts). The
// report itself stays in Neon after that, for get_report_status.
export const TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// How often a client should ask again while the report is being built. A
// small report takes a few seconds, a large one about a minute.
export const POLL_INTERVAL_MS = 5_000;

// ---------------------------------------------------------- the task shapes

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

type TaskBase = {
  taskId: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number;
  pollIntervalMs?: number;
};

// A request the client is to put to the user, here an elicitation form. Keys
// are unique for the task's whole life: this task asks one question, once.
type InputRequest = { method: "elicitation/create"; params: { mode: "form"; message: string; requestedSchema: Record<string, unknown> } };
export const CONFIRM_KEY = "confirm_size";

// What tasks/get returns. A completed task carries the tool's result, a
// failed one a JSON-RPC error, and one waiting for the user the requests.
export type DetailedTask =
  | (TaskBase & { status: "working" | "cancelled" })
  | (TaskBase & { status: "input_required"; inputRequests: Record<string, InputRequest> })
  | (TaskBase & { status: "completed"; result: CallToolResult })
  | (TaskBase & { status: "failed"; error: { code: number; message: string } });

// The client's capabilities come with every request on the 2026-07-28
// protocol (there is no session to remember them in). The SDK types that
// envelope as an open object, so the one key needed is checked with Zod.
const ClientCapabilities = z.object({ extensions: z.record(z.string(), z.unknown()).optional() });

export function clientUsesTasks(extra: ServerContext): boolean {
  const envelope: Record<string, unknown> = extra.mcpReq.envelope ?? {};
  const capabilities = ClientCapabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  return capabilities.success && capabilities.data.extensions?.[TASKS_EXTENSION] !== undefined;
}

// The finished report, as the task's result: the same CallToolResult a tool
// gives. The text is short, for the model; the whole saved report (every
// month, top 10 products and customers) is the structured content.
function reportResult(row: ReportRow, summary: ReportSummary): CallToolResult {
  const period = periodOf(row);
  const short = statusOf(row, "alive").summary;
  const text = [
    `The sales report for ${periodLabel(period)} is built (task ${row.report_id}).`,
    ...(short ? summaryLines(short) : []),
    // Approval happens later, and a finished task never changes, so the
    // result says where to look rather than what the approval did.
    `Before the whole company can see it, an admin must approve it with approve_report; get_report_status with run_id ${row.report_id} says whether that has happened.`,
  ].join("\n");
  return {
    content: [{ type: "text", text }],
    structuredContent: { run_id: row.report_id, year: row.year, period, ...summary },
  };
}

// The question for a long report: its size, in months and orders, and a
// yes-or-no. The answer comes back through tasks/update.
function confirmationRequest(row: ReportRow): InputRequest {
  const period = periodOf(row);
  const orders = row.orders_total === null ? "" : ` and ${row.orders_total.toLocaleString("en-US")} orders`;
  return {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: `This sales report covers ${monthCount(period)} months (${period.from} to ${period.to})${orders}, more than the usual year. Build it?`,
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Build this report", description: "Yes builds it now. No cancels it, and no orders are read.", default: false },
        },
        required: ["confirm"],
      },
    },
  };
}

// The task, read from the report's row and, while it should be working, from
// Cloudflare's word on its run.
export function taskOf(row: ReportRow, run: RunState): DetailedTask {
  const base: TaskBase = {
    taskId: row.report_id,
    createdAt: row.created_at.toISOString(),
    lastUpdatedAt: row.updated_at.toISOString(),
    ttlMs: TASK_TTL_MS,
  };

  // The report was saved: the task's job is done. Whatever happens to it later
  // (approved, expired while waiting) doesn't change a finished task.
  if (row.summary) return { ...base, status: "completed", result: reportResult(row, row.summary) };

  if (isWorking(row)) {
    // The run died without writing down why: the server's own failure, so the
    // task fails with a JSON-RPC error, as the extension asks.
    if (run === "broken" || run === "missing") {
      const message = run === "broken" ? RUN_REASONS.broken : RUN_REASONS.missing;
      return { ...base, status: "failed", statusMessage: message, error: { code: ProtocolErrorCode.InternalError, message } };
    }
    if (row.status === "awaiting_confirmation") {
      return { ...base, status: "input_required", statusMessage: statusOf(row, run).current_step, inputRequests: { [CONFIRM_KEY]: confirmationRequest(row) } };
    }
    // Progress: the step the run has reached, which its steps write to the
    // report's row as they go (src/report-workflow.ts).
    return { ...base, status: "working", statusMessage: statusOf(row, run).current_step, pollIntervalMs: POLL_INTERVAL_MS };
  }

  const reason = row.reason ?? "The report was stopped.";
  if (row.status === "cancelled") return { ...base, status: "cancelled", statusMessage: reason };
  // The run used up all its tries: the server's failure again.
  if (reason === RUN_REASONS.broken) {
    return { ...base, status: "failed", statusMessage: reason, error: { code: ProtocolErrorCode.InternalError, message: reason } };
  }
  // A clear "no" (no orders, too many, the starter left): the tool did its job
  // and its answer is an error result, so the task is completed, not failed.
  return {
    ...base,
    status: "completed",
    statusMessage: reason,
    result: toolError(`The sales report for ${periodLabel(periodOf(row))} was not built. ${reason}`),
  };
}

// ---------------------------------------------------------- registering

// The current month, "YYYY-MM", checked per request so a new month needs no deploy.
const thisMonth = () => new Date().toISOString().slice(0, 7);

// A task ID: bounded (step 16), but not checked as a UUID here, so a
// malformed ID gets the same "Task not found" as an unknown one.
const TaskId = z.string().max(64);

// One answer for every task this caller can't reach: unknown, another
// company's, a colleague's. The extension asks for -32602 here.
const notFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found");

// The user's answer to the form, as the client sends it in tasks/update:
// an elicitation result. Only "accept" with confirm: true is a yes.
// An accept must carry the form's yes or no as a boolean: anything else is
// refused, never read as a no that would cancel the report.
const FormAnswer = z.discriminatedUnion("action", [
  z.object({ action: z.literal("accept"), content: z.object({ confirm: z.boolean() }) }),
  z.object({ action: z.enum(["decline", "cancel"]), content: z.unknown().optional() }),
]);

// Passes the starter's answer to the run waiting for it. The run checks again
// that it comes from its starter and that they are still a member.
async function sendConfirmation(ctx: TenantContext, reportId: string, confirmed: boolean): Promise<void> {
  const event: ConfirmationEvent = { responder: envelopeOf(ctx), confirmed };
  try {
    await inSpan("workflow.send_event", { workflow: "sales-reports", event: CONFIRM_EVENT }, async () =>
      (await env.SALES_REPORTS.get(reportId)).sendEvent({ type: CONFIRM_EVENT, payload: event }),
    );
  } catch (error) {
    logFailure("sales report confirmation", error);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The answer couldn't be passed on just now. Send it again in a moment; nothing was read or cancelled.");
  }
}

// The task with this ID, if it is this caller's own: otherwise not found.
async function readTask(ctx: TenantContext, taskId: string): Promise<ReportRow> {
  let row: ReportRow | null;
  try {
    row = await forTenant(ctx, (db) => findTaskReport(db, ctx.orgId, ctx.userId, taskId));
  } catch (error) {
    // A database error can quote data, so it never goes to the client.
    logFailure("sales report task lookup", error);
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be read just now. Ask again in a moment; the report isn't affected.");
  }
  if (!row) throw notFound();
  return row;
}

// tasks/update and tasks/cancel change things, so they use the same per-user
// write limit as the tools (step 11), as a JSON-RPC error.
async function checkTaskWriteLimit(ctx: TenantContext, method: string): Promise<void> {
  const limited = await checkWriteLimit(ctx, method);
  if (limited) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, limited.content.map((c) => c.text).join(" "));
}

export function registerReportTasks(server: McpServer, ctx: TenantContext): void {
  // Tells clients, in server/discover, that this server can answer with tasks.
  // Merged with the Skills extension's own entry (src/skills.ts).
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  // Shown in the TaskStatus widget (MCP Apps, src/widgets.ts): the host
  // renders the ui:// screen and hands it this tool's result, and the screen
  // follows the report with get_report_status until it is built. Hosts
  // without MCP Apps ignore the pointer and show the text.
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a sales report (progress screen)",
      description:
        `Shows a progress screen in the chat while it builds your company's sales report, then the finished report. The report covers any run of whole months, from 1 to ${MAX_MONTHS}: total orders, units and revenue, every month, and the top 10 products and customers. It is built in the background, which takes from a few seconds to a minute. ` +
        `Use it for a report on a run of months ("July to December") or when the user wants to watch it being built. For a whole calendar year's report meant for the board or for an admin's approval, use start_sales_report. ` +
        `If your client follows MCP tasks, it gets a task and fetches the finished report itself. Otherwise this returns a run_id, and the report is NOT ready yet: don't give any figures, and call get_report_status with the run_id to follow it. ` +
        `Any member may start one, and asking again for the same months while that report is unfinished gives the same report and starts nothing new. A period with more than ${MAX_ORDERS.toLocaleString("en-US")} orders can't be reported. ` +
        `A report longer than ${CONFIRM_ABOVE_MONTHS} months needs the user to confirm its size first: a client that follows tasks asks them with a form; otherwise this tool says the size and starts nothing, and you call it again with confirm_large: true only after the user has said yes. ` +
        `A finished report waits for an admin of the company to approve it before the whole company can see it. ` +
        `Each month a report covers counts against the company plan's monthly report-months. If it would use a quarter or more of them, the user confirms that too: their app shows a form asking them to type the number of months, or, if it can't show forms, this tool starts nothing and returns a confirmation token to send back once they agree. ` +
        `For a quick look at sales right now, use get_sales_summary instead.`,
      inputSchema: z.strictObject({
        from: Month.describe("The first month, as YYYY-MM, for example 2025-07."),
        to: Month.describe(
          `The last month, as YYYY-MM, for example 2026-06: at most ${MAX_MONTHS} months after from, and not after the current month (the current month gives the month so far).`,
        ),
        confirm_large: z
          .boolean()
          .optional()
          .describe(
            `Only for a report longer than ${CONFIRM_ABOVE_MONTHS} months, when this tool asked you to confirm its size: true once the user has said yes to that size. Never set it on your own.`,
          ),
        confirmation: confirmationArg,
      }),
      // No outputSchema: a task is not a structured result, and the SDK would
      // refuse one from a tool that promises structured content. The finished
      // report comes back through tasks/get, with its structured content.
      //
      // It adds a report and changes nothing that exists: not destructive. The
      // same months again give the same report: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.taskStatus.uri } },
    },
    async ({ from, to, confirm_large, confirmation }, extra): Promise<CallToolResult> => {
      const period = Period.safeParse({ from, to });
      if (!period.success) {
        return toolError(`That period can't be reported: ${period.error.issues.map((i) => i.message).join("; ")}. Give from and to as YYYY-MM, from no later than to.`);
      }
      if (to > thisMonth()) {
        return toolError(`${to} hasn't started yet. Choose a last month no later than ${thisMonth()}.`);
      }
      // Rate limit next (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "generate_sales_report");
      if (limited) return limited;

      const usesTasks = clientUsesTasks(extra);
      const long = needsConfirmation(period.data);
      // With tasks, the run itself asks the user, with a form. Without, the
      // plain two-call way: say the size and start nothing until the model
      // comes back with the user's yes.
      const confirmedHere = long && !usesTasks && confirm_large === true;

      let started: Started;
      try {
        if (long && !usesTasks && !confirmedHere) {
          const scope = await forTenant(ctx, (db) => periodScope(db, ctx.orgId, period.data));
          const months = monthCount(period.data);
          return {
            content: [
              {
                type: "text",
                text:
                  `The ${periodLabel(period.data)} sales report would cover ${months} months and ${scope.orders.toLocaleString("en-US")} orders, more than the usual year, so nothing has started yet. ` +
                  "Ask the user to confirm this size. Only if they say yes, call generate_sales_report again with the same months and confirm_large: true.",
              },
            ],
            structuredContent: { period: period.data, months, orders: scope.orders, status: "needs_confirmation" },
          };
        }
        // The plan (step 20): one report-month per month, refused if there
        // is no room, confirmed first if it is a large share of the month's.
        const months = monthCount(period.data);
        const gate = await gateWork(extra, ctx, confirmation, {
          tool: "generate_sales_report",
          kind: "report_months",
          units: months,
          what: `Build the ${periodLabel(period.data)} sales report, which covers ${months} month${months === 1 ? "" : "s"}.`,
          preview: { period: period.data, months, status: "confirmation_needed" },
        });
        if (!gate.go) return gate.result as CallToolResult;
        started = await startRun(ctx, period.data, { confirmed: confirmedHere, plan: gate.plan, charge: gate.charge }).catch(async (error: unknown) => {
          await gate.refund();
          throw error;
        });
        // Only a new run uses the plan; the same report again doesn't.
        if (started.outcome !== "started") await gate.refund();
        // The same months may already be waiting for this person's answer
        // (asked through a task, say): the yes given here answers it.
        if (confirmedHere) {
          const row = await forTenant(ctx, (db) => findTaskReport(db, ctx.orgId, ctx.userId, started.reportId));
          if (row?.status === "awaiting_confirmation") await sendConfirmation(ctx, started.reportId, true);
        }
      } catch (error) {
        logFailure("generate_sales_report", error);
        return toolError(
          "The report couldn't be started just now. Make the same call again in a moment: it carries on with the same report and never starts two. If it keeps failing, tell the user reports are unavailable right now.",
        );
      }
      const { reportId, outcome } = started;
      const label = periodLabel(period.data);

      if (usesTasks) {
        // The task is durable before this answer leaves: its row is committed
        // and its run created, so a tasks/get straight after finds it.
        try {
          const row = await forTenant(ctx, (db) => findTaskReport(db, ctx.orgId, ctx.userId, reportId));
          if (row) {
            // A new task carries no result yet, even one that is already
            // finished: the client reads that with tasks/get.
            const task = taskOf(row, "alive");
            const { taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs } = task;
            const created = { resultType: "task", taskId, status, statusMessage, createdAt, lastUpdatedAt, ttlMs, pollIntervalMs };
            // A CreateTaskResult, not a CallToolResult: the SDK's tools/call
            // passes any resultType through, but its TypeScript type only
            // knows tool results.
            return created as unknown as CallToolResult;
          }
        } catch (error) {
          // The run is started, so fall back to the run_id answer below.
          logFailure("generate_sales_report task", error);
        }
      }

      const text = {
        started: `The ${label} sales report has started, run ID ${reportId}. It is being built in the background and is NOT ready yet. Call get_report_status with this run_id in about 10 seconds.`,
        already_running: `The ${label} sales report was already being built, run ID ${reportId}, so nothing new was started. Call get_report_status with this run_id to see how far it is.`,
        already_built: `The ${label} sales report is already built, run ID ${reportId}, and is waiting for an admin of your company to approve it. get_report_status shows its summary.`,
      }[outcome];
      return { content: [{ type: "text", text }], structuredContent: { run_id: reportId, period: period.data, status: outcome } };
    },
  );

  // tasks/get: the task's status, and once it is completed, its result.
  // Only reads. The task is looked up in Neon first, in the caller's company
  // and for the caller's own user; Cloudflare is asked about the run only for
  // a report that should still be working.
  server.server.setRequestHandler("tasks/get", { params: z.object({ taskId: TaskId }) }, async ({ taskId }) => {
    // Polled on a timer like events/poll, and counted with it (step 16).
    const refused = await checkReadLimit(ctx, "poll", "tasks/get");
    if (refused) throw new ProtocolError(ProtocolErrorCode.InvalidRequest, refused);
    const row = await readTask(ctx, taskId);
    return taskOf(row, isWorking(row) ? await runState(row.report_id) : "alive");
  });

  // tasks/update: the user's answer to the confirmation form. Only the person
  // who started the task finds it (readTask), so the answer comes from the
  // same company and user; the run checks both again, and that they are still
  // a member, when the answer reaches it.
  server.server.setRequestHandler(
    "tasks/update",
    { params: z.object({ taskId: TaskId }) },
    async ({ taskId }, extra) => {
      // The SDK lifts inputResponses off the params (the spec reserves the
      // name on every request) and hands the well-formed entries over here.
      const inputResponses = extra.mcpReq.inputResponses ?? {};
      const malformed = extra.mcpReq.droppedInputResponseKeys ?? [];
      const row = await readTask(ctx, taskId);
      // An answer to a question this task isn't asking (any more) is ignored,
      // as the extension says: the client may send one twice.
      if (row.status !== "awaiting_confirmation" || !(CONFIRM_KEY in inputResponses || malformed.includes(CONFIRM_KEY))) return {};
      const answer = FormAnswer.safeParse(inputResponses[CONFIRM_KEY]);
      if (!answer.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `The answer to ${CONFIRM_KEY} must be an elicitation result: action accept, decline or cancel, and content { confirm: true or false }.`);
      }
      await checkTaskWriteLimit(ctx, "tasks/update");
      const confirmed = answer.data.action === "accept" && answer.data.content.confirm;
      await sendConfirmation(ctx, row.report_id, confirmed);
      return {};
    },
  );

  // tasks/cancel: cancels a report that is still being built or waiting for
  // its starter, and terminates its run. A finished task stays as it is.
  server.server.setRequestHandler("tasks/cancel", { params: z.object({ taskId: TaskId }) }, async ({ taskId }) => {
    const row = await readTask(ctx, taskId);
    if (!isWorking(row)) return {};
    await checkTaskWriteLimit(ctx, "tasks/cancel");
    // The report first: if the run takes one more step before it is
    // terminated, that step finds the report cancelled and stops. Only a
    // report still unfinished is cancelled, so a run that has just saved it
    // (and now waits for an admin's approval) is left alone.
    let cancelled: boolean;
    try {
      cancelled = await forTenant(ctx, (db) => cancelReport(db, ctx.orgId, ctx.userId, row.report_id, REPORT_REASONS.cancelledByUser), { write: true });
    } catch (error) {
      logFailure("tasks/cancel", error);
      throw new ProtocolError(ProtocolErrorCode.InternalError, "The task couldn't be cancelled just now. Try again in a moment.");
    }
    if (cancelled) {
      try {
        await inSpan("workflow.terminate", { workflow: "sales-reports" }, async () => (await env.SALES_REPORTS.get(row.report_id)).terminate());
      } catch (error) {
        // The run had already ended, or Cloudflare couldn't be reached. The
        // report is cancelled either way, and a run that carries on stops at
        // its next step.
        logFailure("tasks/cancel terminate", error);
      }
    }
    return {};
  });
}
