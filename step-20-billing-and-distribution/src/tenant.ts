import type { JWTPayload } from "jose";
import { z } from "zod";
import { ORG_CLAIM } from "./auth";
import { placementOf } from "./db";

// The tenant module: the one place that works out which company a request is
// for, who is asking and what they may do there (TENANCY.md). Every tool gets
// the TenantContext built here and nothing else, and every name the server
// stores under (KV keys, Durable Objects, background messages) is built from
// it with the helpers below, never by hand.

// Better Auth's organization roles. "owner" has every admin right.
export type Role = "owner" | "admin" | "member";
const ROLES = new Set<string>(["owner", "admin", "member"]);
const ADMIN_ROLES = new Set<Role>(["owner", "admin"]);

// Where a company's business data lives (TENANCY.md): shared tables with
// row-level security, or its own Neon project.
export type Tier = "shared" | "dedicated";

// Who is calling, worked out once per request. It comes only from the
// verified token and the database, never from anything the model sends.
// Membership decides which company's data a call may touch; the role
// decides what the call may do there.
export interface TenantContext {
  readonly orgId: string;
  readonly userId: string;
  readonly role: Role;
  readonly tier: Tier;
  // The Hyperdrive binding of the company's database: "HYPERDRIVE" for the
  // shared tier, "HYPERDRIVE_<NAME>" for a dedicated company. Only src/db.ts
  // reads it (and the tier); tools pass the context on without looking.
  readonly database: string;
  // One ID per request, carried into logs and background work, so a queue
  // message or a Workflow run can be traced back to the call that started it.
  readonly requestId: string;
}

export const isAdmin = (ctx: TenantContext): boolean => ADMIN_ROLES.has(ctx.role);

// Better Auth's IDs: letters, digits, "-" and "_". Checking the shape means a
// company or user ID can never smuggle a ":" into a key built from it.
const ID = /^[A-Za-z0-9_-]{1,100}$/;

// Why a request was refused, for the /mcp route to answer with.
export type Refusal = { status: 401 | 403; error: string; description: string };

export type TenantResult = { ctx: TenantContext } | { refused: Refusal };

// The user's role in the company right now, or null if they aren't a member
// (never were, or were removed). Read from D1 on every request, so a removed
// member or a demoted admin loses access on their next call, not when their
// token runs out. The event consumer (step 15) also asks it, before it
// delivers to a subscriber.
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<Role | null> {
  const member = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!member) return null;
  // A role this server doesn't know gets no rights at all, rather than
  // being treated as a member or an admin by accident.
  return ROLES.has(member.role) ? (member.role as Role) : null;
}

// Turns a verified token's claims into the request's tenant context. The
// user is the token's subject and the company is the org_id claim chosen at
// consent; a token speaks for that one company for its whole life.
export async function resolveTenant(
  db: D1Database,
  claims: JWTPayload,
  requestId: string = crypto.randomUUID(),
): Promise<TenantResult> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || typeof orgId !== "string" || !ID.test(userId) || !ID.test(orgId)) {
    // Our tokens always name a company, so this one isn't usable here.
    return {
      refused: {
        status: 401,
        error: "invalid_token",
        description: "This token names no company. Reconnect to sign in and choose your company.",
      },
    };
  }
  const role = await currentRole(db, orgId, userId);
  if (!role) {
    return {
      refused: {
        status: 403,
        error: "forbidden",
        description: "You are not a member of this company any more. Reconnect to sign in again.",
      },
    };
  }
  // Membership is checked first, so a removed member never reaches Neon.
  // Then the tenant router says where this company's data lives.
  const { tier, database } = await placementOf(orgId);
  const ctx: TenantContext = { orgId, userId, role, tier, database, requestId };
  // Frozen, so no handler can change whose request this is.
  return { ctx: Object.freeze(ctx) };
}

// ------------------------------------------------------------- helpers

// Checks one part of a name. A part with ":" could make two different names
// look the same ("a:b" + "c" against "a" + "b:c"), so it is refused.
function part(value: string, what: string): string {
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(value)) {
    throw new Error(`${what} must be 1 to 100 letters, digits, ".", "-" or "_" (got ${JSON.stringify(value.slice(0, 20))})`);
  }
  return value;
}

// A Workers KV key that belongs to the caller's company:
//   tenantKey(ctx, "settings")  ->  "org:<orgId>:settings"
// Two companies can never share a key, because the company comes first and
// comes from the context, not from the caller of this function.
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", part(ctx.orgId, "orgId"), ...parts.map((p) => part(p, "A key part"))].join(":");
}

// A Durable Object name (step 11 on). Per user by default, for drafts and
// rate limits: "org:<orgId>:user:<userId>". Company-wide state, such as a
// company's quota, uses "company": "org:<orgId>".
// A company-wide name needs only the company (the Stripe webhook has no
// user); a user's name without a user fails, as an invalid part does.
export function tenantObjectName(ctx: Pick<TenantContext, "orgId"> & Partial<Pick<TenantContext, "userId">>, scope: "user" | "company" = "user"): string {
  const company = `org:${part(ctx.orgId, "orgId")}`;
  return scope === "company" ? company : `${company}:user:${part(ctx.userId ?? "", "userId")}`;
}

// What every queue message, Workflow run, task and event carries (step 12
// on). The handler re-checks it with resumeTenant before it touches data,
// because the user may have been removed or demoted since.
export const TenantEnvelope = z.strictObject({
  orgId: z.string().regex(ID),
  userId: z.string().regex(ID),
  requestId: z.string().min(1).max(100),
});
export type TenantEnvelope = z.infer<typeof TenantEnvelope>;

export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

// Rebuilds a tenant context from an envelope, checking the user's membership
// and role again now. Returns null if they are no longer a member, so
// background work stops instead of acting for someone who has left.
export async function resumeTenant(db: D1Database, envelope: unknown): Promise<TenantContext | null> {
  const parsed = TenantEnvelope.safeParse(envelope);
  if (!parsed.success) return null;
  const { orgId, userId, requestId } = parsed.data;
  const role = await currentRole(db, orgId, userId);
  if (!role) return null;
  // Looked up again too: the company may have moved database since the
  // work was queued.
  const { tier, database } = await placementOf(orgId);
  return Object.freeze({ orgId, userId, role, tier, database, requestId });
}

// ----------------------------------------------- work with no person behind it

// Some background work acts for nobody (step 16, "authority at run time"):
// writing down that an import was refused, marking rows failed after too
// many tries, posting events to webhooks, re-queuing a delivery. It runs
// under the server's own service identity, one per job, each allowed only
// the one thing written next to it. A service context has a company but no
// user and no role, so it can never pass requireAdmin or save business data
// for anyone (that needs resumeTenant), and logs name it as the actor.
export const SERVICES = {
  "import-refusal": "write down that an import was refused, and why; saves no order",
  "import-dead-letter": "mark the rows of a message that failed too often as failed; saves no order",
  "report-stop": "write down that a report was stopped, and why",
  "event-delivery": "read a company's new events and post them to the webhooks of people who are still members, checked before each post",
  "event-reminder": "put a company's pending event delivery back on the queue",
  "audit-writer": "append the lines of the company's audit log; reads and changes nothing else",
  "billing-webhook": "apply a payment event Stripe signed to the plan of the company whose Checkout session it is; reads and changes only that company's billing records",
} as const;
export type ServiceName = keyof typeof SERVICES;
export type ServiceActor = `service:${ServiceName}`;

export const serviceActor = (service: ServiceName): ServiceActor => `service:${service}`;

export type ServiceContext = Readonly<Pick<TenantContext, "orgId" | "database"> & { actor: ServiceActor }>;

// The company an envelope belongs to, for one named service.
export async function resumeAsService(service: ServiceName, envelope: unknown): Promise<ServiceContext | null> {
  const parsed = TenantEnvelope.safeParse(envelope);
  if (!parsed.success) return null;
  const { orgId } = parsed.data;
  const { database } = await placementOf(orgId);
  return Object.freeze({ orgId, database, actor: serviceActor(service) });
}
