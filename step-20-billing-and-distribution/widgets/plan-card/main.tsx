import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { KpiCard, KpiRow, WidgetShell } from "../shared/ui";
import { useStockroomApp } from "../shared/useStockroomApp";

// PlanCard: the screen for get_my_plan (src/billing-tools.ts, step 20). The
// company's plan and this month's usage against its limits, as KPI cards
// with a meter each. It only shows: no checkout, no payment and no plan
// check live in a screen, because anyone who uses the page can read it (book
// lesson 20.15). Upgrading stays in the chat (upgrade_plan), which sends the
// user to Stripe's own page.

interface UsageView {
  kind: string;
  label: string;
  used: number;
  limit: number;
}
interface PlanView {
  planName: string;
  // Absent where billing links are off: no price is shown then.
  usdPerMonth: number | null;
  status: string;
  month: string;
  resetsOn: string;
  usage: UsageView[];
  canUpgrade: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// Reads the tool's structured result. Anything missing or odd is shown as
// nothing rather than breaking the screen.
function readPlan(structured: unknown): PlanView | null {
  if (!isRecord(structured) || !Array.isArray(structured.usage)) return null;
  return {
    planName: str(structured.plan_name),
    usdPerMonth: typeof structured.usd_per_month === "number" ? structured.usd_per_month : null,
    status: str(structured.status),
    month: str(structured.month),
    resetsOn: str(structured.resets_on),
    usage: structured.usage.filter(isRecord).map((u) => ({ kind: str(u.kind), label: str(u.label), used: num(u.used), limit: num(u.limit) })),
    canUpgrade: structured.can_upgrade === true,
  };
}

function PlanCard() {
  const state = useStockroomApp("Stockroom PlanCard");
  const plan = state.result && !state.result.isError ? readPlan(state.result.structuredContent) : null;
  return (
    <WidgetShell title="Plan and usage" state={state} waiting="Loading your plan…">
      {plan && <Card plan={plan} />}
    </WidgetShell>
  );
}

function Card({ plan }: { plan: PlanView }) {
  return (
    <>
      <KpiRow>
        <KpiCard
          label="Plan"
          value={plan.planName}
          format="text"
          note={[
            plan.usdPerMonth === null ? "" : plan.usdPerMonth === 0 ? "Free" : `$${plan.usdPerMonth} a month`,
            plan.status && plan.status !== "none" ? plan.status : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        />
        {plan.usage.map((u) =>
          u.limit === 0 ? (
            <KpiCard key={u.kind} label={u.label} value="Not included" format="text" note="Not in this plan" />
          ) : (
            <KpiCard key={u.kind} label={u.label} value={u.used} format="count" target={{ value: u.limit, label: "monthly limit" }} />
          ),
        )}
      </KpiRow>
      <p className="sr-muted">
        Usage in {plan.month}, counted per company. It starts again on {plan.resetsOn} (UTC).{" "}
        {plan.canUpgrade ? "To upgrade, ask in the chat." : plan.usdPerMonth === null ? "" : "Only an owner or admin can change the plan."}
      </p>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanCard />
  </StrictMode>,
);
