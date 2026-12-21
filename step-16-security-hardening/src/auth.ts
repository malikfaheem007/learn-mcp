import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { STOCKROOM_SCOPES } from "./scopes";
import { dataText } from "./tool-result";

// A person's display name as stored (step 16): one line of plain text, at
// most 80 characters, never empty. See dataText in src/tool-result.ts.
export function cleanName(name: unknown): string {
  return dataText(name, 80) || "Stockroom user";
}

// Everything this file needs from the Worker's environment.
export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
}

// The claim in each access token that names the company the user connected
// with. Tools read the company only from here, never from tool arguments.
export const ORG_CLAIM = "org_id";

// Fetches a client's Client ID Metadata Document (for example ChatGPT's
// https://chatgpt.com/oauth/client.json) on Cloudflare Workers.
//
// Better Auth's own transport (`@better-auth/cimd/node`) needs Node's DNS and
// socket APIs, which Workers don't have. On Workers, outbound fetch() leaves
// through Cloudflare's network, which doesn't route to private or internal
// addresses, and the CIMD plugin already rejects non-HTTPS URLs and
// non-public hosts before fetching. What we must add ourselves is refusing
// redirects: with redirect "manual", a 301/302/303/307/308 comes back as a
// response the plugin rejects, instead of being followed somewhere else.
// A 304 Not Modified (the plugin revalidating its cache) is passed through.
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  if (url.protocol !== "https:") {
    throw new TypeError("Client metadata must be fetched over HTTPS");
  }
  // "manual", not "error": Workers rejects redirect: "error" with a TypeError.
  return fetch(input, { ...init, redirect: "manual" });
};

// The first company a user joined (on sign-up, their personal company).
async function firstOrgId(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt LIMIT 1")
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId ?? null;
}

// How many companies a user belongs to.
export async function companyCount(db: D1Database, userId: string): Promise<number> {
  const row = await db.prepare("SELECT count(*) AS n FROM member WHERE userId = ?").bind(userId).first<{ n: number }>();
  return row?.n ?? 0;
}

// Whether to show the company picker (/select-company) while connecting.
// Only for someone in two or more companies, and never on the way back from
// the picker itself (isContinuation): answering yes there too would send the
// person back to the picker forever, a loop that only shows once deployed,
// where the session cookie survives between connections.
export async function needsCompanyPicker(db: D1Database, userId: string, isContinuation: boolean): Promise<boolean> {
  return !isContinuation && (await companyCount(db, userId)) > 1;
}

// The company to put in the access token: the one picked on the session
// (the picker sets it), if the user is still a member there, otherwise their
// first company. Never a company they don't belong to.
export async function companyForToken(db: D1Database, userId: string, active: string | null | undefined): Promise<string> {
  if (active) {
    const member = await db
      .prepare("SELECT 1 AS yes FROM member WHERE userId = ? AND organizationId = ?")
      .bind(userId, active)
      .first();
    if (member) return active;
  }
  const first = await firstOrgId(db, userId);
  if (!first) throw new Error("This account is not in a company yet");
  return first;
}

// Builds a Better Auth instance for one request. Workers bindings (DB, env)
// are only available per request, and the book's lab found that reusing one
// instance across requests can hang, so we build a fresh one each time.
export function createAuth(env: AuthEnv) {
  const baseURL = env.BETTER_AUTH_URL;

  const auth = betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth talks to D1 directly; the tables come from migrations/.
    database: env.DB,

    // People sign in with an email address and a password, on our own page.
    emailAndPassword: { enabled: true, minPasswordLength: 8 },

    // The JWT plugin's own /token route would hand out session JWTs signed
    // with the same key as access tokens, so they could be mistaken for
    // access tokens. Better Auth's docs say to turn both off for MCP.
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // A display name is chosen by the person, even before they join a
          // company (an invitee signs up first), and admins later see it in
          // tool results. So it is stored as one short line of plain text
          // (step 16, cleanName below).
          before: async (user) => ({ data: { ...user, name: cleanName(user.name) } }),
          // Every user belongs to a company. On first sign-up, create a
          // personal company with the new user as its admin.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id}`,
                userId: user.id,
              },
            });
          },
        },
        // The same when someone changes their name later.
        update: {
          before: async (user) => ({ data: typeof user.name === "string" ? { ...user, name: cleanName(user.name) } : user }),
        },
      },
      session: {
        create: {
          // A new session starts with no active company. Pick the user's
          // first company, so the consent step knows which company to put
          // in the token.
          before: async (session) => {
            const orgId = await firstOrgId(env.DB, session.userId);
            return { data: { ...session, activeOrganizationId: orgId } };
          },
        },
      },
    },

    plugins: [
      // Signs access tokens as JWTs and publishes the public keys at
      // /api/auth/jwks, so /mcp can check a token without a database call.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. The person who creates a
      // company becomes its admin; people added later are members.
      organization({
        creatorRole: "admin",
        // This server sends no email, so the only proof that the person
        // accepting is the person invited is a VERIFIED email address that
        // matches the invitation (TENANCY.md, "Known gaps").
        requireEmailVerificationOnInvitation: true,
        // Two days, written out so src/members.ts uses the same.
        invitationExpiresIn: 2 * 24 * 60 * 60,
      }),

      // The OAuth server for MCP clients. It issues tokens bound to our
      // /mcp URL and serves the discovery documents clients look for.
      mcp({
        resource: `${baseURL}/mcp`,
        // The scopes a client may ask for (step 16, src/scopes.ts): the
        // usual OpenID ones plus Stockroom's four. Consent shows the ones
        // asked for, and the token carries the ones granted.
        scopes: ["openid", "profile", "email", "offline_access", ...STOCKROOM_SCOPES],
        loginPage: "/sign-in",
        consentPage: "/consent",
        // Dynamic Client Registration stays off: Claude and ChatGPT both
        // identify themselves with a Client ID Metadata Document (cimd below).
        allowDynamicClientRegistration: false,
        // Strict refresh: a used refresh token can never be replayed.
        refreshTokenReuseInterval: 0,
        // Which company the token speaks for. Someone in two or more
        // companies is sent to the company picker after signing in; it sets
        // the session's active company and continues the flow. The token
        // then gets that company, checked to be one of theirs. Right after
        // sign-up the session has no active company yet, so the user's first
        // company is used. A token never names no company.
        postLogin: {
          page: "/select-company",
          shouldRedirect: ({ session, isContinuation }) => needsCompanyPicker(env.DB, session.userId, isContinuation),
          consentReferenceId: ({ session }) =>
            companyForToken(env.DB, session.userId, (session as { activeOrganizationId?: string | null }).activeOrganizationId),
        },
        customAccessTokenClaims: ({ referenceId }) => ({ [ORG_CLAIM]: referenceId }),
      }),

      // Client ID Metadata Documents: a client's ID is the URL of a JSON file
      // describing it, which we fetch and check before showing consent.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
