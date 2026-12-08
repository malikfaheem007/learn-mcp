import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type AuthInfo, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { createAuth, ORG_CLAIM } from "./auth";
import { consentPage, signInPage } from "./pages";
import { registerSalesTools } from "./sales-tools";
import { toolError } from "./tool-result";

// Stockroom's sales server (since step 5). Business data lives in
// Neon Postgres, reached only through Hyperdrive and src/db.ts as the
// least-privilege connector role, and sign-in data stays in D1. The sales
// tools are in src/sales-tools.ts.

// Company roles that may use admin-only tools. Better Auth's built-in
// "owner" role has every admin right, so it counts too.
const ADMIN_ROLES = new Set(["admin", "owner"]);

// ------------------------------------------------------------- identity

// Who is calling, as the server worked it out for this one request. It comes
// only from the verified access token and the database, never from anything
// the model sends, so a tool can trust it.
export interface Identity {
  userId: string;
  orgId: string;
  role: string;
}

// Reads the identity the /mcp route attached to this request (see below).
function identityOf(ctx: McpRequestContext): Identity {
  const identity = ctx.authInfo?.extra?.identity as Identity | undefined;
  // /mcp only calls the MCP handler after the token was checked and the
  // identity attached, so a missing identity is a bug, not a user error.
  if (!identity) throw new Error("No verified identity on this request");
  return identity;
}

// Turns verified token claims into an identity. The user ID is the token's
// subject and the company is the org_id claim set at consent. The role is
// looked up now, on every request, so a user removed from the company or
// demoted loses access on their next call, not when their token expires.
export async function resolveIdentity(db: D1Database, claims: JWTPayload): Promise<Identity | null> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || typeof orgId !== "string") return null;
  const member = await db
    .prepare("SELECT role FROM member WHERE userId = ? AND organizationId = ?")
    .bind(userId, orgId)
    .first<{ role: string }>();
  return member ? { userId, orgId, role: member.role } : null;
}

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so no request can see another request's state. The request
// context carries the caller's verified identity, and every tool below works
// only on that caller's company.
function buildServer(ctx: McpRequestContext): McpServer {
  const who = identityOf(ctx);
  const server = new McpServer({ name: "learn-mcp-step-07", version: "1.0.0" });

  // ---------------------------------------------------------------- tools

  const Member = z.object({
    name: z.string(),
    email: z.string(),
    role: z.string().describe("The member's role in the company: admin or member (owner for a company's owner)."),
  });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "Lists the people in your company with their email and role (admin or member). Only company admins may use this; for members it returns a not-allowed error.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(Member) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      // The role check runs on every call, here on the server. Hiding the tool
      // from members would not be enough: anyone who knows its name can call
      // it. The role was looked up in the database for this request.
      if (!ADMIN_ROLES.has(who.role)) {
        return toolError(
          `Not allowed (403): only company admins can list members, and your role is "${who.role}". Ask an admin of your company if you need this list.`,
        );
      }
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt
          LIMIT 100`,
      )
        .bind(who.orgId)
        .all<z.infer<typeof Member>>();
      const lines = results.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
      return {
        content: [{ type: "text", text: `${results.length} member(s) in your company:\n${lines.join("\n")}` }],
        structuredContent: { members: results },
      };
    },
  );

  // The sales tools get the verified identity as their tenant context; they
  // use only its company.
  registerSalesTools(server, who);

  return server;
}

// Created once when the Worker starts. It serves /mcp and calls buildServer
// for every request, so nothing about a request is kept in module scope.
const handler = createMcpHandler(buildServer, { route: "/mcp" });

// For the tests only: calls the MCP server with an identity the test chooses,
// skipping the token check, so the tests can act as several users. It is not
// reachable over HTTP; requests from outside always go through the /mcp route
// below, which verifies the token and looks up the role first.
export function callMcpAs(identity: Identity, request: Request): Promise<Response> {
  return handler.fetch(request, {
    authInfo: { token: "test", clientId: "test", scopes: [], extra: { identity } },
  });
}

// ---------------------------------------------------------------- routes

// OAuth endpoints a browser-based client (such as the MCP Inspector) calls
// with fetch(), so they need CORS. None of them uses cookies, so allowing any
// origin is safe. The sign-in, authorize and consent endpoints use the
// session cookie and are deliberately left without CORS.
function isPublicOAuthPath(path: string): boolean {
  return (
    path.startsWith("/.well-known/") ||
    path === "/api/auth/oauth2/token" ||
    path === "/api/auth/oauth2/revoke" ||
    path === "/api/auth/jwks"
  );
}

function withPublicCors(response: Response): Response {
  const res = new Response(response.body, response);
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Method, Mcp-Name, MCP-Protocol-Version, DPoP");
  // Lets a browser client read the 401's pointer to the sign-in metadata.
  res.headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;

    // The pages a person sees while connecting (see src/pages.ts).
    if (request.method === "GET" && path === "/sign-in") return signInPage();
    if (request.method === "GET" && path === "/consent") return consentPage();

    // Better Auth: sign-in, OAuth (authorize, token, consent), the signing
    // keys, and the discovery documents clients look for after a 401.
    if (path.startsWith("/.well-known/") || path.startsWith("/api/auth/")) {
      if (isPublicOAuthPath(path)) {
        if (request.method === "OPTIONS") return withPublicCors(new Response(null, { status: 204 }));
        return withPublicCors(await createAuth(env).handler(request));
      }
      return createAuth(env).handler(request);
    }

    if (path === "/mcp") {
      // CORS preflight carries no token; the MCP handler answers it.
      if (request.method === "OPTIONS") return handler(request, env, ctx);

      // Without a valid token for this server (signature, issuer, audience
      // /mcp, expiry), requireMcpAuth answers 401 with a WWW-Authenticate
      // header pointing at /.well-known/oauth-protected-resource, which starts
      // the client's sign-in. With one, it passes us the verified claims.
      const auth = createAuth(env);
      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          const identity = await resolveIdentity(env.DB, claims);
          if (!identity) {
            return Response.json(
              {
                error: "forbidden",
                error_description: "You are not a member of this company any more. Reconnect to sign in again.",
              },
              { status: 403 },
            );
          }
          const authInfo: AuthInfo = {
            token: req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "",
            clientId: typeof claims.azp === "string" ? claims.azp : "",
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
            expiresAt: claims.exp,
            extra: { identity },
          };
          return handler.fetch(req, { authInfo });
        },
        { resource: `${env.BETTER_AUTH_URL}/mcp` },
      );
      const response = await protectedMcp(request);
      return response.status === 401 || response.status === 403 ? withPublicCors(response) : response;
    }

    return new Response("learn-mcp-step-07: the MCP endpoint is at /mcp", {
      status: 404,
    });
  },
} satisfies ExportedHandler<Env>;
