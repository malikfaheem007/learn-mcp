import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { BillingError, refreshPlan, startCheckout } from "./billing";
import { billingLinksOn, companyUsageOf, resetsOn, USAGE_KINDS, type UsageKind } from "./company-usage";
import { askToOpenUrl, clientCanOpenUrls, openedUrlAnswer } from "./confirm";
import { MemberError } from "./members";
import { describePlan, PAID_PLAN_IDS, PLAN_IDS, PLANS } from "./plans";
import { StripeError } from "./stripe";
import { isAdmin, type TenantContext } from "./tenant";
import { logFailure, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { WIDGETS } from "./widgets";

// The billing tools (step 20).
// - get_my_plan: the company's plan and this month's usage, with a small
//   screen. Never counted, so a company at its limit can still see why.
// - upgrade_plan: a link to Stripe's own Checkout page, opened OUTSIDE the
//   chat (URL-mode elicitation where the client supports it, the plain link
//   otherwise). It changes nothing itself: the plan changes only when Stripe
//   confirms the payment to the webhook (src/billing.ts).
// No card form, no payment and no plan check ever happen inside the chat or
// a screen (book lessons 17.9 and 20.15).

const UNAVAILABLE =
  "Stockroom couldn't start the checkout just now. Try the same call again in a moment; if it keeps failing, tell the user payments are unavailable right now.";

const KIND_LABELS: Record<UsageKind, string> = { calls: "Tool calls", report_months: "Report-months", import_rows: "Imported rows" };

// links: BILLING_LINKS (cloudflare.config.ts). Off, for a listing that may
// not show plans or promote upgrades, get_my_plan shows the plan's name and
// usage but no price and no plans link, and upgrade_plan isn't registered.
export function registerBillingTools(server: McpServer, ctx: TenantContext, links = billingLinksOn()): void {
  // ------------------------------------------------------------ get_my_plan

  const Usage = z.object({
    kind: z.enum(["calls", "report_months", "import_rows"]),
    label: z.string(),
    used: z.number(),
    limit: z.number(),
    left: z.number(),
  });

  server.registerTool(
    "get_my_plan",
    {
      title: "Get my company's plan and usage",
      description:
        "Shows your company's Stockroom plan, its status, and this month's usage against the plan's limits: tool calls, report-months (one per month a sales report covers) and imported rows. " +
        (links
          ? "Use it when the user asks about their plan, their usage or their limits, or after a call was refused with \"Plan limit reached\", or to check whether an upgrade has gone through. "
          : "Use it when the user asks about their plan, their usage or their limits, or after a call was refused with \"Plan limit reached\". ") +
        "It is never counted against the limits. It shows a small screen; there is no checkout in it.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        plan: z.enum(PLAN_IDS),
        plan_name: z.string(),
        usd_per_month: z.number().optional().describe("The plan's price, absent where billing links are off."),
        status: z.string().describe("Stripe's subscription status (active, past_due, canceled...), or none for a company that has never paid."),
        period_end: z.string().nullable().describe("When the paid period ends or renews, or null."),
        month: z.string().describe("The month being counted, YYYY-MM (UTC)."),
        resets_on: z.string().describe("The day the counts start again (UTC)."),
        usage: z.array(Usage),
        plans_url: z.string().optional().describe("The public plans page, to open in a browser; absent where billing links are off."),
        can_upgrade: z.boolean().describe("True if this user is an owner or admin and upgrade_plan is offered."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGETS.planCard.uri } },
    },
    async () => {
      try {
        // Neon's answer, copied into the usage object on the way, so this
        // shows an upgrade the moment the webhook has saved it.
        const { plan, account } = await refreshPlan(ctx);
        const snapshot = await companyUsageOf(ctx).snapshot();
        const limits = PLANS[plan].limits;
        const usage = USAGE_KINDS.map((kind) => ({
          kind,
          label: KIND_LABELS[kind],
          used: snapshot.used[kind],
          limit: limits[kind],
          left: Math.max(0, limits[kind] - snapshot.used[kind]),
        }));
        const plansUrl = `${env.BETTER_AUTH_URL}/plans`;
        const canUpgrade = links && isAdmin(ctx);
        const lines = usage.map((u) => `- ${u.label}: ${u.used.toLocaleString("en-US")} of ${u.limit.toLocaleString("en-US")}`);
        const planWords = links ? describePlan(PLANS[plan]) : `the ${PLANS[plan].name} plan`;
        const next = !links
          ? ""
          : canUpgrade
          ? plan === "team"
            ? "This is the largest plan."
            : "You can upgrade with upgrade_plan; the plans are at " + plansUrl + "."
          : "Only an owner or admin of the company can change the plan; the plans are at " + plansUrl + ".";
        return {
          content: [
            {
              type: "text",
              text: `Your company is on ${planWords} (status: ${account.status}). Usage in ${snapshot.month} (starts again on ${resetsOn()} UTC):\n${lines.join("\n")}${next ? `\n${next}` : ""}`,
            },
          ],
          structuredContent: {
            plan,
            plan_name: PLANS[plan].name,
            ...(links ? { usd_per_month: PLANS[plan].usdPerMonth } : {}),
            status: account.status,
            period_end: account.current_period_end,
            month: snapshot.month,
            resets_on: resetsOn(),
            usage,
            ...(links ? { plans_url: plansUrl } : {}),
            can_upgrade: canUpgrade,
          },
        };
      } catch (error) {
        logFailure("get_my_plan", error);
        return toolError("Stockroom couldn't read your plan just now. Try the same call again in a moment.");
      }
    },
  );

  // ----------------------------------------------------------- upgrade_plan

  // Not offered at all where billing links are off: a listing that may not
  // start a subscription doesn't get a tool for it.
  if (!links) return;

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade your company's plan (owners and admins only)",
      description:
        `Starts an upgrade of your company's Stockroom plan to Pro or Team. Plans: ${PAID_PLAN_IDS.map((id) => describePlan(PLANS[id])).join("; ")}. ` +
        "Use it only when the user asks to upgrade or to buy a plan. The user pays on Stripe's secure Checkout page, in their own browser: their app offers to open it, or, if it can't, this returns the link to give them. Never ask for card details in the chat. " +
        "Calling it changes nothing: the plan changes only after Stripe confirms the payment, usually within seconds; get_my_plan shows it. The link works for 24 hours. Only company owners and admins may use this.",
      inputSchema: z.strictObject({
        plan: z.enum(PAID_PLAN_IDS).describe("The plan to buy: pro or team."),
      }),
      outputSchema: z.object({
        plan: z.enum(PAID_PLAN_IDS),
        status: z
          .enum(["checkout_created", "checkout_opened", "checkout_not_opened"])
          .describe("checkout_created: here is the link. checkout_opened: the user opened Stripe's page. checkout_not_opened: they didn't. In every case the plan has NOT changed yet."),
        checkout_url: z.string().optional().describe("Stripe's Checkout page, to open in a browser."),
      }),
      // It creates a Checkout session at Stripe (outside this server) and
      // each call makes a new one, but it neither charges nor deletes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }, extra): Promise<CallToolResult> => {
      const name = PLANS[plan].name;
      // The retry after the client offered the page: the sealed state says
      // the server already made this checkout, so nothing new is made.
      const answered = openedUrlAnswer(extra, "upgrade_plan");
      if (answered !== null) {
        const opened = answered === "accept";
        return {
          content: [
            {
              type: "text",
              text: opened
                ? `The user opened Stripe's Checkout page for ${name}. The plan changes only once Stripe confirms the payment, usually within seconds of paying: call get_my_plan to check. If they closed the page without paying, nothing has changed.`
                : `The user didn't open Stripe's Checkout page, so nothing was paid and the plan hasn't changed. Don't ask again unless they do.`,
            },
          ],
          structuredContent: { plan, status: opened ? "checkout_opened" : "checkout_not_opened" },
        };
      }

      // Rate limit first (step 11): a refused call creates nothing at Stripe.
      const limited = await checkWriteLimit(ctx, "upgrade_plan");
      if (limited) return limited;
      try {
        const started = await startCheckout(ctx, plan);
        if (clientCanOpenUrls(extra)) {
          // input_required with a URL-mode elicitation: the client opens
          // Stripe's page in the user's browser, never a form in the chat.
          return (await askToOpenUrl(extra, {
            tool: "upgrade_plan",
            message: `Open Stripe's secure Checkout page to pay for Stockroom ${name} ($${PLANS[plan].usdPerMonth} a month). Your plan changes once Stripe confirms the payment.`,
            url: started.url,
          })) as unknown as CallToolResult;
        }
        // The fallback: the same link as plain text.
        return {
          content: [
            {
              type: "text",
              text: `Give the user this link to open in their browser and pay for ${name} on Stripe's secure page: ${started.url}\nTheir plan changes once Stripe confirms the payment, usually within seconds. Nothing has changed yet. The link works for 24 hours.`,
            },
          ],
          structuredContent: { plan, status: "checkout_created", checkout_url: started.url },
        };
      } catch (error) {
        if (error instanceof MemberError || error instanceof BillingError) return toolError(error.message);
        logFailure("upgrade_plan", error);
        if (error instanceof StripeError) return toolError(`${error.message} Tell the user payments are unavailable right now.`);
        return toolError(UNAVAILABLE);
      }
    },
  );
}
