import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { BillingError, startCheckout } from "./billing";
import { MemberError } from "./members";
import { describePlan, PAID_PLAN_IDS, PLANS } from "./plans";
import { StripeError } from "./stripe";
import type { TenantContext } from "./tenant";
import { logFailure, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";

// The billing tools (step 20). upgrade_plan hands out a link to Stripe's own
// Checkout page and changes nothing itself: the plan changes only when Stripe
// confirms the payment to the webhook (src/billing.ts). No card form, no
// payment and no plan check ever happen inside the chat or a widget (book
// lessons 17.9 and 20.15).

const UNAVAILABLE =
  "Stockroom couldn't start the checkout just now. Try the same call again in a moment; if it keeps failing, tell the user payments are unavailable right now.";

export function registerBillingTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade your company's plan (owners and admins only)",
      description:
        `Starts an upgrade of your company's Stockroom plan and returns a link to Stripe's secure Checkout page, where the user pays. Plans: ${PAID_PLAN_IDS.map((id) => describePlan(PLANS[id])).join("; ")}. ` +
        "Use it only when the user asks to upgrade or to buy a plan. Give the user the link to open in their browser; never ask for card details in the chat. " +
        "Calling it changes nothing: the plan changes only after Stripe confirms the payment, usually within seconds of paying. The link works for 24 hours. Only company owners and admins may use this.",
      inputSchema: z.strictObject({
        plan: z.enum(PAID_PLAN_IDS).describe("The plan to buy: pro or team."),
      }),
      outputSchema: z.object({
        plan: z.enum(PAID_PLAN_IDS),
        status: z.literal("checkout_created").describe("A checkout link was made; the plan has NOT changed yet."),
        checkout_url: z.string().describe("Stripe's Checkout page, to open in a browser."),
      }),
      // It creates a Checkout session at Stripe (outside this server) and
      // each call makes a new one, but it neither charges nor deletes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ plan }) => {
      // Rate limit first (step 11): a refused call creates nothing at Stripe.
      const limited = await checkWriteLimit(ctx, "upgrade_plan");
      if (limited) return limited;
      try {
        const started = await startCheckout(ctx, plan);
        return {
          content: [
            {
              type: "text",
              text: `Open this link in your browser to pay for ${PLANS[plan].name} on Stripe's secure page: ${started.url}\nYour plan changes once Stripe confirms the payment, usually within seconds. Nothing has changed yet. The link works for 24 hours.`,
            },
          ],
          structuredContent: { plan, status: "checkout_created" as const, checkout_url: started.url },
        };
      } catch (error) {
        if (error instanceof MemberError || error instanceof BillingError) return toolError(error.message);
        if (error instanceof StripeError) {
          logFailure("upgrade_plan", error);
          return toolError(`${error.message} Tell the user payments are unavailable right now.`);
        }
        logFailure("upgrade_plan", error);
        return toolError(UNAVAILABLE);
      }
    },
  );
}
