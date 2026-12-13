import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import { EMAIL, inviteMember, MemberError, myCompanies, removeMember, requireAdmin, INVITATION_DAYS } from "./members";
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
  SIGNOFF_STEP,
  writePlaybook,
} from "./playbook";
import { PLAYBOOK_URI } from "./skills";
import { tenantKey, type TenantContext } from "./tenant";
import { checkWriteLimit } from "./user-state";
import { logFailure, toolError } from "./tool-result";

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
        "Lists the companies you belong to, your role in each, and which one this connection works in. Every other tool works only in that one company. No tool can switch company: to work in another company, the user disconnects this app and connects again, then picks that company when asked.",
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
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " <- this connection" : ""}`);
        return {
          content: [{ type: "text", text: `You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n\n${howToSwitch}` }],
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
        "Returns your company's settings: its currency, the month its financial year starts, and the order total from which an order counts as a large sale. Use them to present amounts and periods the way your company expects. Any member may read them.",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ settings: Settings }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { settings } = await loadSettings(ctx);
        if (!settings) {
          return toolError(
            "Your company has no settings yet. A company admin can set them with update_company_settings (currency, fiscal_year_start_month and sales_threshold). Until then, don't assume a currency or financial year.",
          );
        }
        return { content: [{ type: "text", text: describeSettings(settings) }], structuredContent: { settings } };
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
        "Changes your company's settings. Give only the settings to change; the first time a company sets them, all three are needed. Only company admins may use this; for members it returns a not-allowed error. Confirm the new values with the user before calling.",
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
      description: `Invites a person, by email address, to join your company as a member or an admin. This server sends no email: tell the user to give the invitee the acceptance link in the result. The invitee opens it, signs in (or creates an account) with exactly that email address, and accepts. The invitation lasts ${INVITATION_DAYS} days; inviting the same address again renews it. Only company admins may use this.`,
      inputSchema: z.strictObject({
        email: z.string().max(254).regex(EMAIL, "Give one email address, such as sara@example.com.").describe("The invitee's email address."),
        role: z.enum(["member", "admin"]).default("member").describe("member (the default) or admin. Admins can change settings and manage members."),
      }),
      outputSchema: z.object({
        email: z.string(),
        role: z.enum(["member", "admin"]),
        expires_at: z.string(),
        status: z.enum(["invited", "invitation renewed"]),
        accept_link: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role }) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "invite_member");
      if (limited) return limited;
      try {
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
        "Removes a member from your company, by email address. They lose access on their very next call. First call it without confirm to see who would be removed and check with the user; then call again with confirm: true. You can't remove yourself, and only an owner can remove an owner. Only company admins may use this.",
      inputSchema: z.strictObject({
        email: z.string().max(254).regex(EMAIL, "Give one email address, such as sara@example.com.").describe("The member's email address, as list_company_members shows it."),
        confirm: z.boolean().default(false).describe("false (the default) only shows who would be removed; true removes them."),
      }),
      outputSchema: z.object({ email: z.string(), name: z.string(), role: z.string(), removed: z.boolean() }),
      // Removing someone can't be undone by calling again (they would need a
      // new invitation), so clients should ask before it runs.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirm }) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "remove_member");
      if (limited) return limited;
      try {
        const removal = await removeMember(ctx, email, confirm);
        const text = removal.removed
          ? `Removed ${removal.name} <${removal.email}> (${removal.role}) from your company. Their next call is refused.`
          : `This would remove ${removal.name} <${removal.email}> (${removal.role}) from your company. Nothing has changed yet. If the user confirms, call remove_member again with confirm: true.`;
        return { content: [{ type: "text", text }], structuredContent: { ...removal } };
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return failed("remove_member", error);
      }
    },
  );
}
