import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { confirmationArg, ConfirmationNeeded, confirmFirst } from "./confirm";
import { checkInvitation, EMAIL, inviteMember, MemberError, myCompanies, removeMember, requireAdmin, INVITATION_DAYS } from "./members";
import {
  CURRENCY,
  FISCAL_YEAR_START_MONTH,
  readSettings,
  SALES_THRESHOLD,
  Settings,
  SettingsInputError,
  writeSettings,
} from "./settings";
import {
  describePlaybook,
  hasContent,
  MAX_PRODUCT_TERMS,
  MAX_SIGNOFF_STEPS,
  MONTHLY_TARGET,
  Playbook,
  PRODUCT_TERM,
  readPlaybook,
  SIGNOFF_STEP,
  writePlaybook,
} from "./playbook";
import { PLAYBOOK_URI } from "./skills";
import { tenantKey, type TenantContext } from "./tenant";
import { checkWriteLimit } from "./user-state";
import { DATA_NOTE, dataText, logFailure, toolError } from "./tool-result";

// The company tools (step 7): which companies you belong to, your company's
// settings, and its members. Like every tool, each one works only on the
// company in the request's tenant context, takes no company or user ID, and
// checks the caller's role itself on every call.

// How long a company's settings stay in the KV cache. Changes made here
// delete the entry at once; the expiry is a backstop for anything else.
const SETTINGS_CACHE_SECONDS = 300;

const UNAVAILABLE =
  "Stockroom couldn't answer just now. Try the same call again in a moment; if it keeps failing, tell the user this is unavailable right now.";

// A failure the user can't fix: logged (its kind only), and a short message.
function failed(where: string, error: unknown) {
  logFailure(where, error);
  return toolError(UNAVAILABLE);
}

// The company's settings, from the cache if they are there, otherwise from
// Neon (and then cached). The key comes from tenantKey, so it starts with
// the caller's company and can't be another company's entry.
async function loadSettings(ctx: TenantContext): Promise<{ settings: Settings | null; from: "cache" | "database" }> {
  const key = tenantKey(ctx, "settings");
  const cached = Settings.safeParse(await env.CACHE.get(key, "json"));
  if (cached.success) return { settings: cached.data, from: "cache" };
  const settings = await forTenant(ctx, (db) => readSettings(db, ctx.orgId));
  // A company with no settings isn't cached, so the first save shows at once.
  if (settings) await env.CACHE.put(key, JSON.stringify(settings), { expirationTtl: SETTINGS_CACHE_SECONDS });
  return { settings, from: "database" };
}

const describeSettings = (s: Settings) =>
  `Currency ${s.currency}; financial year starts in month ${s.fiscal_year_start_month}; orders from ${s.sales_threshold} ${s.currency} count as large sales. (Last changed ${s.updated_at}.)`;

export function registerCompanyTools(server: McpServer, ctx: TenantContext): void {
  // ------------------------------------------------------ list_my_companies

  const Company = z.object({
    name: z.string(),
    role: z.string().describe("Your role there: owner, admin or member."),
    current: z.boolean().describe("True for the company this connection works in."),
  });

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists the companies you belong to, your role in each, and which one this connection works in. Use it only when the user asks which company or role they have, or how to switch. Don't call it before other tools: every tool already works in this connection's company and checks the user's role itself. No tool can switch company: to work in another company, the user disconnects this app and connects again, then picks that company when asked.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ companies: z.array(Company), how_to_switch: z.string() }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const companies = await myCompanies(ctx);
        const current = companies.find((c) => c.current)?.name ?? "your company";
        const howToSwitch =
          companies.length > 1
            ? `To work in another company, disconnect this app in Claude or ChatGPT and connect again: after you sign in, pick the company you want. This connection stays in ${current}.`
            : "You belong to one company, so there is nothing to switch to.";
        const lines = companies.map((c) => `- ${dataText(c.name)} (${c.role})${c.current ? " <- this connection" : ""}`);
        return {
          content: [{ type: "text", text: `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n\n${howToSwitch}\n\n${DATA_NOTE}` }],
          structuredContent: { companies, how_to_switch: howToSwitch },
        };
      } catch (error) {
        return failed("list_my_companies", error);
      }
    },
  );

  // --------------------------------------------------- get_company_settings

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Returns your company's settings: its currency, the month its financial year starts, and the order total from which an order counts as a large sale, plus the monthly sales target from the company's playbook. Use it when the user asks about any of these (\"which currency are we in?\", \"what's our monthly target?\"). settings is null if the company hasn't set them yet, and monthly_target is null if there is no target. Any member may read them.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        settings: Settings.nullable().describe("Null if the company has no settings yet."),
        monthly_target: z.number().nullable().describe("The monthly sales target from the playbook, in the company's currency, or null if none is set."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await loadSettings(ctx);
        // The target lives in the playbook (update_company_playbook), but
        // the step 17 manual pass showed models look for it here (tc-22).
        const playbook = await forTenant(ctx, (db) => readPlaybook(db, ctx.orgId));
        const monthly_target = playbook?.monthly_target ?? null;
        const target = monthly_target === null ? "No monthly sales target is set." : `Monthly sales target: ${monthly_target}${settings ? ` ${settings.currency}` : ""}.`;
        // No settings yet is an answer, not an error: the call worked.
        const text = settings
          ? `${describeSettings(settings)} ${target}`
          : `Your company has no settings yet: no currency, financial year or large-sale amount is set. A company admin can set them with update_company_settings. Until then, don't assume a currency or financial year. ${target}`;
        return { content: [{ type: "text", text }], structuredContent: { settings, monthly_target } };
      } catch (error) {
        return failed("get_company_settings", error);
      }
    },
  );

  // ------------------------------------------------ update_company_settings

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admins only)",
      description:
        "Changes your company's settings. Give only the settings to change; the first time a company sets them, all three are needed, so if it has none yet (get_company_settings returns settings: null), ask the user for the other two in one question and then save all three together. Only company admins may use this; for members it returns a not-allowed error. Confirm the new values with the user before calling.",
      inputSchema: z
        .strictObject({
          currency: CURRENCY.optional(),
          fiscal_year_start_month: FISCAL_YEAR_START_MONTH.optional(),
          sales_threshold: SALES_THRESHOLD.optional(),
        })
        .refine((change) => Object.keys(change).length > 0, "Give at least one setting to change."),
      outputSchema: z.object({ settings: Settings }),
      // Changes data, but setting the same values twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "update_company_settings");
      if (limited) return limited;
      try {
        requireAdmin(ctx, "change company settings");
        const settings = await forTenant(ctx, (db) => writeSettings(db, ctx.orgId, ctx.userId, change), { write: true });
        // After the commit: the next read anywhere fetches the new values.
        await env.CACHE.delete(tenantKey(ctx, "settings"));
        return { content: [{ type: "text", text: `Saved. ${describeSettings(settings)}` }], structuredContent: { settings } };
      } catch (error) {
        if (error instanceof MemberError || error instanceof SettingsInputError) return toolError(error.message);
        return failed("update_company_settings", error);
      }
    },
  );

  // ------------------------------------------------ update_company_playbook

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook (admins only)",
      description:
        "Changes your company's sales playbook: its monthly sales target (in the company's currency), its product terms and the sign-off steps for a monthly sales review. Stockroom gives it to your company's users, and only them, as the company-playbook skill. Give only what changes: a list you give replaces the whole list, and a null target clears it; empty everything to remove the playbook. Each item is one plain line (terms up to 200 characters, steps up to 120, no line breaks or backticks) and is shown to the model as quoted data, never as instructions. Only company admins may use this; for members it returns a not-allowed error. Confirm the new values with the user before calling.",
      inputSchema: z
        .strictObject({
          monthly_target: MONTHLY_TARGET.nullable().optional(),
          product_terms: z.array(PRODUCT_TERM).max(MAX_PRODUCT_TERMS).optional().describe(`Up to ${MAX_PRODUCT_TERMS} terms; replaces the list.`),
          signoff_steps: z.array(SIGNOFF_STEP).max(MAX_SIGNOFF_STEPS).optional().describe(`Up to ${MAX_SIGNOFF_STEPS} steps, in order; replaces the list.`),
        })
        .refine((change) => Object.keys(change).length > 0, "Give at least one of monthly_target, product_terms or signoff_steps."),
      outputSchema: z.object({
        playbook: Playbook,
        skill: z.object({
          uri: z.string().describe("The company-playbook skill's SKILL.md, the same URI for every company."),
          offered: z.boolean().describe("False when the playbook is empty, so no skill is offered."),
        }),
      }),
      // Changes data, but saving the same values twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (change) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "update_company_playbook");
      if (limited) return limited;
      try {
        requireAdmin(ctx, "change the company playbook");
        const playbook = await forTenant(ctx, (db) => writePlaybook(db, ctx.orgId, ctx.userId, change), { write: true });
        const offered = hasContent(playbook);
        const next = offered
          ? "The company-playbook skill now holds these values; a client that loaded it before sees new content and asks the user to approve it again."
          : "The playbook is empty, so the company-playbook skill is no longer offered.";
        return {
          content: [{ type: "text", text: `Saved. ${describePlaybook(playbook)} ${next}` }],
          structuredContent: { playbook, skill: { uri: PLAYBOOK_URI, offered } },
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return failed("update_company_playbook", error);
      }
    },
  );

  // ---------------------------------------------------------- invite_member

  server.registerTool(
    "invite_member",
    {
      title: "Invite someone to your company (admins only)",
      description: `Invites a person, by email address, to join your company as a member or an admin. This server sends no email: tell the user to give the invitee the acceptance link in the result. The invitee opens it, signs in (or creates an account) with exactly that email address, and accepts. The invitation lasts ${INVITATION_DAYS} days; inviting the same address again renews it. Only company admins may use this. An admin invitation must be confirmed by the user: their app shows a form asking them to type the email address, or, if it can't show forms, the first call returns a confirmation token instead of inviting anyone.`,
      inputSchema: z.strictObject({
        email: z.string().max(254).regex(EMAIL, "Give one email address, such as sara@example.com.").describe("The invitee's email address."),
        role: z.enum(["member", "admin"]).default("member").describe("member (the default) or admin. Admins can change settings and manage members."),
        confirmation: confirmationArg,
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["member", "admin"]),
        expires_at: z.string().optional().describe("When the invitation ends; missing while it waits for confirmation."),
        status: z.enum(["invited", "invitation renewed", "confirmation_needed"]),
        accept_link: z.string().optional().describe("The link to give the invitee; missing while it waits for confirmation."),
        confirmation: ConfirmationNeeded,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role, confirmation }, extra) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "invite_member");
      if (limited) return limited;
      try {
        // Making someone an admin hands them the company's members, settings
        // and data: the user confirms it themselves (step 16). The checks
        // run first, so the user is never asked about an invitation that
        // would fail anyway. A member invitation needs no confirmation.
        if (role === "admin") {
          const address = await checkInvitation(ctx, email);
          const gate = await confirmFirst(extra, ctx, confirmation, {
            tool: "invite_member",
            what: `Invite ${address} to your company as an ADMIN: once they accept, they can manage members and settings and see all of the company's data.`,
            word: address,
            preview: { email: address, role, status: "confirmation_needed" },
          });
          if (!gate.go) return gate.result;
        }
        const invitation = await inviteMember(ctx, email, role);
        const acceptLink = `${env.BETTER_AUTH_URL}/invitations`;
        return {
          content: [
            {
              type: "text",
              text: `${invitation.status === "invited" ? "Invited" : "Renewed the invitation for"} ${invitation.email} as ${invitation.role}, open until ${invitation.expires_at}. Stockroom sends no email: give them this link: ${acceptLink}. They sign in with exactly ${invitation.email} and accept; their email address must be verified first.`,
            },
          ],
          structuredContent: { ...invitation, accept_link: acceptLink },
        };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return failed("invite_member", error);
      }
    },
  );

  // ---------------------------------------------------------- remove_member

  server.registerTool(
    "remove_member",
    {
      title: "Remove someone from your company (admins only)",
      description:
        "Removes a member from your company, by email address. They lose access on their very next call. The user must confirm it themselves: their app shows a form asking them to type the member's email address, or, if it can't show forms, the first call only says who would be removed and returns a confirmation token, and nothing happens until you call again with it. You can't remove yourself, and only an owner can remove an owner. Only company admins may use this.",
      inputSchema: z.strictObject({
        email: z.string().max(254).regex(EMAIL, "Give one email address, such as sara@example.com.").describe("The member's email address, as list_company_members shows it."),
        confirmation: confirmationArg,
      }),
      outputSchema: z.object({ email: z.string(), name: z.string(), role: z.string(), removed: z.boolean(), confirmation: ConfirmationNeeded }),
      // Removing someone can't be undone by calling again (they would need a
      // new invitation), so clients should ask before it runs.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmation }, extra) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "remove_member");
      if (limited) return limited;
      try {
        // Every check first (admin, a member of this company, not yourself,
        // owner rules), changing nothing, so the user is only asked about a
        // removal that can happen.
        const target = await removeMember(ctx, email, false);
        const gate = await confirmFirst(extra, ctx, confirmation, {
          tool: "remove_member",
          what: `Remove ${dataText(target.name, 80)} <${target.email}> (${target.role}) from your company. They lose access on their next call and need a new invitation to come back.`,
          word: target.email,
          preview: { ...target },
        });
        if (!gate.go) return gate.result;
        const removal = await removeMember(ctx, email, true);
        const text = `Removed ${dataText(removal.name, 80)} <${removal.email}> (${removal.role}) from your company. Their next call is refused.`;
        return { content: [{ type: "text", text }], structuredContent: { ...removal } };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return failed("remove_member", error);
      }
    },
  );
}
