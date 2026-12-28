import type { McpServer } from "@modelcontextprotocol/server";
import { AUDITED_METHODS, recordAudit, type AuditResult } from "./audit";
import { spendUsage } from "./billing";
import { limitMessage, PLAN_LIMIT } from "./company-usage";
import { inSpan } from "./observability";
import type { TenantContext } from "./tenant";
import { logFailure, toolError } from "./tool-result";
import { checkReadLimit, RATE_LIMITED, type ReadKind } from "./user-state";

// Every tool call passes through here (step 16), so no tool can forget:
// 1. the company's plan (step 20): the call is counted against the month's
//    tool calls, and refused, before anything else, if the plan has none
//    left (src/company-usage.ts). Screens' calls come through here too;
// 2. a read-only tool takes a slot from the user's read limit (write tools
//    already take one from the write limit, as their first line);
// 3. after the call, one line goes to the audit log (src/audit.ts).
// The same for the MCP methods that change something (AUDITED_METHODS).
// buildServer (src/index.ts) calls guardCalls before registering anything.

// The two read tools that call Workers AI, limited more tightly.
const SEARCH_TOOLS = new Set(["search_sales_policy", "find_products"]);

// The tools a company at its limit can still use, and that aren't counted:
// seeing its own plan, and upgrading it (book lesson 17.9: a lapsed plan
// still needs a way out).
export const UNMETERED_TOOLS: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan"]);

// Counts one call for the caller's company. The refusal's text, or null to go
// on. If the count can't be reached, the call is refused with a "try again":
// running unmetered would let an outage hand out free calls.
async function checkPlan(ctx: TenantContext): Promise<string | null> {
  try {
    const spend = await spendUsage(ctx, "calls", 1);
    if (spend.status === "limit") return limitMessage(ctx, "calls", spend);
    if (spend.status === "plan_unknown") throw new Error("plan still unknown after a refresh");
    return null;
  } catch (error) {
    logFailure("plan check", error);
    return "Stockroom couldn't check your company's plan just now. Try the same call again in a moment.";
  }
}

// How a tool call ended, for the audit log. Only the shape of the result is
// read, never its text, except the fixed words a rate-limit refusal starts with.
export function resultOf(result: unknown): AuditResult {
  if (typeof result !== "object" || result === null) return "ok";
  const r = result as { resultType?: unknown; isError?: unknown; structuredContent?: unknown; content?: unknown };
  if (r.resultType === "input_required") return "input_required";
  if (r.resultType === "task") return "task_created";
  if (r.isError === true) {
    const first = Array.isArray(r.content) ? (r.content[0] as { text?: unknown } | undefined)?.text : undefined;
    if (typeof first === "string" && first.startsWith(PLAN_LIMIT)) return "plan_limit";
    return typeof first === "string" && first.startsWith(RATE_LIMITED) ? "rate_limited" : "error";
  }
  // A destructive tool's first call without forms hands out a confirmation
  // token (src/confirm.ts) and does nothing yet.
  const structured = r.structuredContent as { status?: unknown; confirmation?: { token?: unknown } } | undefined;
  if (structured?.status === "confirmation_needed" || typeof structured?.confirmation?.token === "string") return "confirmation_needed";
  return "ok";
}

// Why a call failed, for the logs (step 17): a short fixed label, so a query
// can count failures by kind. Read from the result's shape and the fixed
// words our own refusals start with, never from data. Undefined if it worked.
//   exception     the tool threw (a bug, or the SDK refused the call)
//   rate_limited  a rate limit refused it before it did anything
//   plan_limit    the company's plan had none of it left (step 20)
//   not_allowed   the user's role doesn't allow it (403)
//   unavailable   Neon, Workers AI, a queue or a Workflow couldn't be reached
//   refused       anything else it declined: bad input, not found, a rule
export type ErrorType = "exception" | "rate_limited" | "plan_limit" | "not_allowed" | "unavailable" | "refused";

export function errorTypeOf(result: unknown, threw: boolean): ErrorType | undefined {
  if (threw) return "exception";
  const r = (typeof result === "object" && result !== null ? result : {}) as { isError?: unknown; content?: unknown };
  if (r.isError !== true) return undefined;
  const first = Array.isArray(r.content) ? (r.content[0] as { text?: unknown } | undefined)?.text : undefined;
  const text = typeof first === "string" ? first : "";
  if (text.startsWith(RATE_LIMITED)) return "rate_limited";
  if (text.startsWith(PLAN_LIMIT)) return "plan_limit";
  if (text.startsWith("Not allowed (403)")) return "not_allowed";
  // Every "try again" message for an unreachable service says "just now".
  if (/\bjust now\b/.test(text)) return "unavailable";
  return "refused";
}

// The client app that made the call, from the verified token.
function clientOf(extra: unknown): string {
  const clientId = (extra as { http?: { authInfo?: { clientId?: unknown } } } | undefined)?.http?.authInfo?.clientId;
  return typeof clientId === "string" ? clientId : "";
}

export function guardCalls(server: McpServer, ctx: TenantContext): void {
  // Tools. The SDK's registerTool is generic over each tool's schemas; this
  // wrapper only wraps the callback, so it passes the rest through as is
  // (hence `any`, as in requireToolScopes).
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: any, callback: any) => {
    const readOnly = config?.annotations?.readOnlyHint === true;
    const kind: ReadKind = SEARCH_TOOLS.has(name) ? "search" : "read";
    // One span per tool call (src/observability.ts), so the database, queue
    // and Workflow spans of a call nest under the tool that made them.
    const guarded = (...params: unknown[]) =>
      inSpan("tool.call", { tool: name, org: ctx.orgId, user: ctx.userId, request: ctx.requestId }, async () => {
        const started = Date.now();
        const client = clientOf(params[params.length - 1]);
        let result: unknown;
        let threw = false;
        try {
          if (!UNMETERED_TOOLS.has(name)) {
            const refused = await checkPlan(ctx);
            if (refused) {
              result = toolError(refused);
              return result;
            }
          }
          if (readOnly) {
            const refused = await checkReadLimit(ctx, kind, name);
            if (refused) {
              result = toolError(refused);
              return result;
            }
          }
          result = await callback(...params);
          return result;
        } catch (error) {
          threw = true;
          result = { isError: true };
          throw error;
        } finally {
          await recordAudit(ctx, {
            client,
            action: name,
            result: resultOf(result),
            ms: Date.now() - started,
            errorType: errorTypeOf(result, threw),
          });
        }
      });
    return register(name, config, guarded as any);
  }) as typeof server.registerTool;

  // Methods. Only the ones in AUDITED_METHODS are wrapped; every other
  // handler, the SDK's own included, is registered unchanged.
  const audited = new Set<string>(AUDITED_METHODS);
  const setRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = ((method: string, ...rest: any[]) => {
    if (!audited.has(method)) return (setRequestHandler as any)(method, ...rest);
    const handler = rest[rest.length - 1] as (...params: unknown[]) => Promise<unknown>;
    const guarded = async (...params: unknown[]) => {
      const started = Date.now();
      const client = clientOf(params[params.length - 1]);
      let result: AuditResult = "error";
      try {
        const answer = await handler(...params);
        result = "ok";
        return answer;
      } catch (error) {
        result = error instanceof Error && error.message.startsWith(RATE_LIMITED) ? "rate_limited" : "error";
        throw error;
      } finally {
        // A method answers a refusal by throwing, so "error" is its exception.
        const errorType: ErrorType | undefined = result === "ok" ? undefined : result === "rate_limited" ? "rate_limited" : "exception";
        await recordAudit(ctx, { client, action: method, result, ms: Date.now() - started, errorType });
      }
    };
    return (setRequestHandler as any)(method, ...rest.slice(0, -1), guarded);
  }) as typeof server.server.setRequestHandler;
}
