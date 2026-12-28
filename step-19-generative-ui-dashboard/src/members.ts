import { env } from "cloudflare:workers";
import { createAuth } from "./auth";
import { isAdmin, type Role, type TenantContext } from "./tenant";

// People and companies, in the sign-in database (D1), for the company tools
// (src/company-tools.ts).
//
// Better Auth's organization plugin has HTTP endpoints for inviting and
// removing members, but they need a signed-in BROWSER session (a cookie), and
// a tool call carries the connector's OAuth access token instead. So the
// tools write through Better Auth's own database adapter, with the same rows
// and the same rules the plugin uses, and do the plugin's role check
// themselves, from the tenant context. Reads are plain SQL on D1, like
// list_company_members.
//
// The invitee accepts on this server's /invitations page, signed in, where
// the plugin's accept-invitation endpoint checks that their VERIFIED email
// matches (requireEmailVerificationOnInvitation in src/auth.ts). This server
// sends no email: see TENANCY.md, "Known gaps".

// How long an invitation stays open: Better Auth's default, two days.
export const INVITATION_DAYS = 2;

// A request the admin can fix, or one they may not make. The tool shows the
// message as a recoverable error.
export class MemberError extends Error {}

// What an email address must look like before it goes near the database.
export const EMAIL = /^[^\s@"'<>]{1,64}@[^\s@"'<>]{1,190}\.[A-Za-z]{2,}$/;

const normalize = (email: string) => email.trim().toLowerCase();

// The admins-only rule, in one place, with the same 403 wording as
// list_company_members.
export function requireAdmin(ctx: TenantContext, what: string): void {
  if (!isAdmin(ctx)) {
    throw new MemberError(
      `Not allowed (403): only company admins can ${what}, and your role is "${ctx.role}". Ask an admin of your company to do it.`,
    );
  }
}

// ---------------------------------------------------------------- companies

export interface MyCompany {
  name: string;
  role: string;
  current: boolean;
}

// Every company the caller belongs to, marking the one this connection works
// in. Only the caller's own memberships: their user ID comes from the token.
export async function myCompanies(ctx: TenantContext): Promise<MyCompany[]> {
  const { results } = await env.DB.prepare(
    `SELECT o.id AS id, o.name AS name, m.role AS role
       FROM member m JOIN organization o ON o.id = m.organizationId
      WHERE m.userId = ?
      ORDER BY m.createdAt
      LIMIT 50`,
  )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  // The IDs stay on the server: the model has no use for them, and no tool
  // takes one.
  return results.map((c) => ({ name: c.name, role: c.role, current: c.id === ctx.orgId }));
}

// --------------------------------------------------------------- invitations

export interface Invitation {
  email: string;
  role: "member" | "admin";
  expires_at: string;
  status: "invited" | "invitation renewed";
}

// The checks an invitation must pass, without inviting anyone: the caller is
// an admin, the address looks like one, and it isn't a member yet. Returns
// the address as it will be stored. invite_member runs this before asking
// the user to confirm an admin invitation (step 16), and inviteMember runs
// it again right before writing.
export async function checkInvitation(ctx: TenantContext, rawEmail: string): Promise<string> {
  requireAdmin(ctx, "invite people");
  const email = normalize(rawEmail);
  if (!EMAIL.test(email)) throw new MemberError(`"${rawEmail}" doesn't look like an email address. Check it with the user.`);

  const already = await env.DB.prepare(
    `SELECT 1 AS yes FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first();
  if (already) throw new MemberError(`${email} is already a member of your company. Nothing to do.`);
  return email;
}

// Invites an email address into the caller's company. Inviting the same
// address again renews the open invitation (new role, new expiry) instead of
// making a second one, so a retried call does no harm.
export async function inviteMember(ctx: TenantContext, rawEmail: string, role: "member" | "admin"): Promise<Invitation> {
  const email = await checkInvitation(ctx, rawEmail);

  const auth = await createAuth(env).$context;
  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const open = await env.DB.prepare(
    `SELECT id FROM invitation WHERE organizationId = ? AND email = ? AND status = 'pending' ORDER BY createdAt DESC LIMIT 1`,
  )
    .bind(ctx.orgId, email)
    .first<{ id: string }>();

  if (open) {
    await auth.adapter.update({
      model: "invitation",
      where: [
        { field: "id", value: open.id },
        { field: "organizationId", value: ctx.orgId },
      ],
      update: { role, expiresAt, inviterId: ctx.userId },
    });
    return { email, role, expires_at: expiresAt.toISOString(), status: "invitation renewed" };
  }

  await auth.adapter.create({
    model: "invitation",
    data: {
      id: auth.generateId({ model: "invitation" }) || crypto.randomUUID(),
      organizationId: ctx.orgId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { email, role, expires_at: expiresAt.toISOString(), status: "invited" };
}

// ------------------------------------------------------------------ removal

export interface Removal {
  email: string;
  name: string;
  role: string;
  removed: boolean;
}

// Removes a member from the caller's company. Without `confirm` it changes
// nothing and says who would be removed: remove_member uses that to run
// every check before it asks the user to confirm (step 16, src/confirm.ts),
// then calls again with confirm, which runs the checks once more.
//
// Once removed, the person's next call to this server is refused (403):
// src/tenant.ts reads membership from this table on every request, so their
// access token, still valid for a few minutes, no longer opens anything.
export async function removeMember(ctx: TenantContext, rawEmail: string, confirm: boolean): Promise<Removal> {
  requireAdmin(ctx, "remove members");
  const email = normalize(rawEmail);
  const target = await env.DB.prepare(
    `SELECT m.id AS id, m.userId AS userId, m.role AS role, u.name AS name
       FROM member m JOIN user u ON u.id = m.userId
      WHERE m.organizationId = ? AND lower(u.email) = ?`,
  )
    .bind(ctx.orgId, email)
    .first<{ id: string; userId: string; role: Role; name: string }>();
  // The same words whether the person doesn't exist or is in another company.
  if (!target) throw new MemberError(`${email} isn't a member of your company. Use list_company_members to see who is.`);
  if (target.userId === ctx.userId) {
    throw new MemberError("You can't remove yourself: that could leave your company without an admin. Ask another admin to do it.");
  }
  if (target.role === "owner" && ctx.role !== "owner") {
    throw new MemberError(`Not allowed (403): ${email} is the company's owner, and only an owner can remove an owner.`);
  }
  if (!confirm) return { email, name: target.name, role: target.role, removed: false };

  const auth = await createAuth(env).$context;
  // Scoped to this company as well as the row, so a wrong ID can never
  // remove someone from another company.
  await auth.adapter.delete({
    model: "member",
    where: [
      { field: "id", value: target.id },
      { field: "organizationId", value: ctx.orgId },
    ],
  });
  // Their open sessions stop pointing at this company, so their next
  // connection starts in one of their remaining companies.
  await auth.adapter.updateMany({
    model: "session",
    where: [
      { field: "userId", value: target.userId },
      { field: "activeOrganizationId", value: ctx.orgId },
    ],
    update: { activeOrganizationId: null },
  });
  // And an old invitation can't bring them straight back.
  await auth.adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });
  return { email, name: target.name, role: target.role, removed: true };
}
