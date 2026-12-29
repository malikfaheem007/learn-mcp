import type { CallToolResult, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server";
import { allowanceOf, chargeWork, type Allowance } from "./billing";
import { limitMessage, type UsageKind } from "./company-usage";
import { confirmFirst } from "./confirm";
import { PLANS, type PlanId } from "./plans";
import type { TenantContext } from "./tenant";
import { toolError } from "./tool-result";

// Work counted by its size (step 20): a sales report uses one report-month
// per month it covers, an import one imported row per row. Before such work
// starts, a tool calls gateWork, which
// 1. refuses at once, with the plan-limit message, work the plan has no room
//    for, before the user is asked anything;
// 2. asks the user first (step 16's sealed confirmation, a form or the
//    two-call token) when the work would use a large share of the month's
//    limit, saying how much;
// 3. counts it in the company's usage object, in one step, so two pieces of
//    work at once can't both take the last of it.

// From this share of the monthly limit on, the user confirms first.
export const LARGE_SHARE = 0.25;

const WORDS: Record<UsageKind, string> = { calls: "tool calls", report_months: "report-months", import_rows: "imported rows" };

// "It will use 12 of your company's 24 report-months this month (50%), leaving 12."
export function shareSentence(kind: UsageKind, units: number, allowance: Allowance): string {
  const percent = allowance.limit === 0 ? 100 : Math.round((units / allowance.limit) * 100);
  return (
    `It will use ${units.toLocaleString("en-US")} of your company's ${allowance.limit.toLocaleString("en-US")} ${WORDS[kind]} this month on ${PLANS[allowance.plan].name} (${percent}%), ` +
    `leaving ${Math.max(0, allowance.left - units).toLocaleString("en-US")}.`
  );
}

// Whether `units` would need the user's confirmation.
export const isLargeShare = (units: number, allowance: Allowance): boolean => allowance.limit > 0 && units / allowance.limit >= LARGE_SHARE;

export type WorkGate =
  | { go: true; refund: () => Promise<void>; plan: PlanId; charge: { units: number; month: string } }
  | { go: false; result: CallToolResult | InputRequiredResult };

export async function gateWork(
  extra: ServerContext,
  ctx: TenantContext,
  confirmation: string | undefined,
  spec: { tool: string; kind: UsageKind; units: number; what: string; preview: Record<string, unknown> },
): Promise<WorkGate> {
  const allowance = await allowanceOf(ctx, spec.kind);
  if (spec.units > allowance.left) {
    return { go: false, result: toolError(limitMessage(ctx, spec.kind, allowance, spec.units)) };
  }
  if (isLargeShare(spec.units, allowance)) {
    const gate = await confirmFirst(extra, ctx, confirmation, {
      tool: spec.tool,
      what: `${spec.what} ${shareSentence(spec.kind, spec.units, allowance)}`,
      word: String(spec.units),
      preview: spec.preview,
    });
    if (!gate.go) return gate;
  }
  const charged = await chargeWork(ctx, spec.kind, spec.units);
  if (!charged.ok) return { go: false, result: toolError(limitMessage(ctx, spec.kind, charged.spend, spec.units)) };
  return { go: true, refund: charged.refund, plan: allowance.plan, charge: { units: spec.units, month: charged.month } };
}
