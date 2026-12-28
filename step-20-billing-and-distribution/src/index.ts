import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type AuthInfo, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { consumeAuditQueue } from "./audit";
import { createAuth } from "./auth";
import { stripeWebhook } from "./billing";
import { registerBillingTools } from "./billing-tools";
import { guardCalls } from "./call-guard";
import { registerCompanyTools } from "./company-tools";
import { verifyRequestState, withToolCall } from "./confirm";
import { registerDashboardTools } from "./dashboard-tools";
import { registerDraftTools } from "./draft-tools";
import { consumeEventQueue } from "./event-consumer";
import { registerEventDelivery } from "./event-methods";
import { registerEventTools } from "./event-tools";
import { registerEvents } from "./events";
import { consumeImportQueues } from "./import-consumer";
import { registerImportTools } from "./import-tools";
import { billingCancelledPage, billingDonePage, consentPage, invitationsPage, plansPage, selectCompanyPage, signInPage } from "./pages";
import { registerReportTasks } from "./report-tasks";
import { registerReportTools } from "./report-tools";
import { registerSalesTools } from "./sales-tools";
import { FIRST_SCOPES, methodScopeChallenge, requireToolScopes, SCOPE, STOCKROOM_SCOPES } from "./scopes";
import { queueRole } from "./queues";
import { registerSearchTools } from "./search-tools";
import { stockroomSkills } from "./skills";
import { isAdmin, resolveTenant, type TenantContext } from "./tenant";
import { DATA_NOTE, dataText, logFailure, toolError } from "./tool-result";
import { registerWidgets } from "./widgets";

// The per-user Durable Object class (step 11). Cloudflare looks for a Durable
// Object class among the main module's exports, so it is exported from here
// (cloudflare.config.ts binds it). Tools reach a user's object only through
// userStateOf in src/user-state.ts.
export { UserState } from "./user-state";

// The sales report Workflow (step 13), exported for the same reason. It is
// started through the SALES_REPORTS binding.
export { SalesReportWorkflow } from "./report-workflow";

// Each company's webhook subscriptions and delivery ledger (step 15),
// exported for the same reason. Reached only through companyEventsOf in
// src/company-events.ts.
export { CompanyEvents } from "./company-events";
export { CompanyUsage } from "./company-usage";

// Stockroom's sales server (since step 5). Business data lives in
// Neon Postgres, reached only through Hyperdrive and src/db.ts as the
// least-privilege connector role, and sign-in data stays in D1. The sales
// tools are in src/sales-tools.ts.

// ------------------------------------------------------------- identity

// Reads the tenant context the /mcp route built for this request (see below,
// and src/tenant.ts). /mcp only calls the MCP handler after the token was
// checked and the context built, so a missing one is a bug, not a user error.
function tenantOf(request: McpRequestContext): TenantContext {
  const tenant = request.authInfo?.extra?.tenant as TenantContext | undefined;
  if (!tenant) throw new Error("No tenant context on this request");
  return tenant;
}

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so no request can see another request's state. Every tool
// below gets the caller's tenant context and works only on that company.
// The server's only resources are the widgets' ui:// screens (src/widgets.ts),
// which are the same for every user and hold no company data.
function buildServer(request: McpRequestContext): McpServer {
  const ctx = tenantOf(request);
  // requestState.verify: every request that carries a requestState (a
  // destructive tool's confirmation form coming back, src/confirm.ts) is
  // checked against our HMAC key and its binding BEFORE the tool runs. A bad,
  // changed, expired or someone else's state never reaches a tool.
  const server = new McpServer({ name: "learn-mcp-step-20", version: "1.2.0" }, { requestState: { verify: verifyRequestState } });
  // Every tool below must name its OAuth scope (src/scopes.ts). The SDK then
  // checks the token's scopes before the tool runs, and answers 403
  // insufficient_scope if one is missing.
  requireToolScopes(server);
  // Every tool call then takes a slot from the user's rate limit (reads
  // here, writes in the tool itself) and leaves a line in the audit log
  // (src/call-guard.ts, src/audit.ts).
  guardCalls(server, ctx);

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
      // strictObject: an argument the tool doesn't define, such as an org_id
      // the model adds, is refused rather than silently dropped.
      inputSchema: z.strictObject({}),
      outputSchema: z.object({ members: z.array(Member) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      // The role check runs on every call, here on the server. Hiding the tool
      // from members would not be enough: anyone who knows its name can call
      // it. The role was looked up in the database for this request.
      if (!isAdmin(ctx)) {
        return toolError(
          `Not allowed (403): only company admins can list members, and your role is "${ctx.role}". Ask an admin of your company if you need this list.`,
        );
      }
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt
          LIMIT 100`,
      )
        .bind(ctx.orgId)
        .all<z.infer<typeof Member>>();
      // Display names are chosen by each person, including an invitee before
      // they join: data, kept to one line (step 16).
      const lines = results.map((m) => `- ${dataText(m.name, 80)} <${m.email}> (${m.role})`);
      return {
        content: [{ type: "text", text: `${results.length} member(s) in your company:\n${lines.join("\n")}\n\n${DATA_NOTE}` }],
        structuredContent: { members: results },
      };
    },
  );

  // The company, sales and search tools all get the same tenant context.
  registerCompanyTools(server, ctx);
  registerSalesTools(server, ctx);
  // The intent-driven dashboard (step 19).
  registerDashboardTools(server, ctx);
  registerSearchTools(server, ctx);
  registerDraftTools(server, ctx);
  registerImportTools(server, ctx);
  registerReportTools(server, ctx);
  registerReportTasks(server, ctx);
  // Plans and payment (step 20): a Checkout link, never a payment in chat.
  registerBillingTools(server, ctx);

  // The events (step 15): events/list and the capability that tells clients
  // they exist (src/events.ts), then events/poll, events/subscribe and
  // events/unsubscribe for this caller's company (src/event-methods.ts),
  // and list_recent_events, the fallback tool for clients without events
  // (src/event-tools.ts).
  registerEvents(server);
  registerEventDelivery(server, ctx);
  registerEventTools(server, ctx);

  // The screens (MCP Apps) that tools can show their results in.
  registerWidgets(server);

  // The skills (Skills over MCP): playbooks for using these tools, chosen
  // for this caller (src/skills.ts). Attached before the handler connects.
  stockroomSkills(ctx).attach(server);

  return server;
}

// Created once when the Worker starts. It serves /mcp and calls buildServer
// for every request, so nothing about a request is kept in module scope.
const handler = createMcpHandler(buildServer, { route: "/mcp" });

// For the tests only: calls the MCP server with a tenant context the test
// chooses, skipping the token check, so the tests can act as several users.
// It is not reachable over HTTP; requests from outside always go through the
// /mcp route below, which verifies the token and builds the context first.
// The token's scopes default to all four, so tests that aren't about scopes
// test the role and the data; test/scopes.test.ts passes fewer.
export async function callMcpAs(tenant: TenantContext, request: Request, scopes: string[] = STOCKROOM_SCOPES): Promise<Response> {
  return handler.fetch(request, {
    authInfo: await withToolCall(request, { token: "test", clientId: "test", scopes, extra: { tenant } }),
  });
}

// The MCP method a request carries, for the request log. A 2026-07-28 client
// names it in the Mcp-Method and Mcp-Name headers; an older one only in the
// JSON-RPC body, read from a copy so the handler still gets the original.
// Only names are kept: a tool's name, or a URI under skill:// or ui://, which
// hold no company data. Anything else is left out.
async function mcpCallOf(request: Request): Promise<{ method?: string; name?: string }> {
  const keep = (name: unknown) =>
    typeof name === "string" && (/^[a-z_]{1,64}$/.test(name) || /^(skill|ui):\/\/[\w./-]{1,200}$/.test(name)) ? name : undefined;
  const header = request.headers.get("Mcp-Method");
  if (header) return { method: header.slice(0, 64), name: keep(request.headers.get("Mcp-Name")) };
  if (request.method !== "POST") return { method: request.method };
  try {
    const body = (await request.clone().json()) as { method?: unknown; params?: { name?: unknown; uri?: unknown } };
    const method = typeof body.method === "string" ? body.method.slice(0, 64) : undefined;
    return { method, name: keep(body.params?.name ?? body.params?.uri) };
  } catch {
    return {};
  }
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

    // The pages a person sees while connecting, and the page where an
    // invitee accepts an invitation (see src/pages.ts).
    if (request.method === "GET" && path === "/sign-in") return signInPage();
    if (request.method === "GET" && path === "/select-company") return selectCompanyPage();
    if (request.method === "GET" && path === "/consent") return consentPage();
    if (request.method === "GET" && path === "/invitations") return invitationsPage();

    // Plans and payment (step 20). The plans page is public; Stripe's
    // Checkout sends the payer back to /billing/done or /billing/cancelled.
    // Neither page changes anything: only the webhook below does.
    if (request.method === "GET" && path === "/plans") return plansPage();
    if (request.method === "GET" && path === "/billing/done") return billingDonePage();
    if (request.method === "GET" && path === "/billing/cancelled") return billingCancelledPage();

    // Stripe's webhook: no token and no user. It is believed only once its
    // Stripe-Signature checks out (src/stripe.ts), and the company comes
    // only from our own record of the Checkout session (src/billing.ts).
    if (path === "/stripe/webhook") {
      if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
      return stripeWebhook(request);
    }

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

      // Without a valid token for this server, requireMcpAuth answers 401
      // with a WWW-Authenticate header pointing at
      // /.well-known/oauth-protected-resource, which starts the client's
      // sign-in, and naming the scopes to ask for. It checks:
      // - the signature, against our own signing keys (JWKS), so only a token
      //   this server issued passes;
      // - the issuer (iss): our own authorization server, /api/auth;
      // - the audience (aud): exactly this server's /mcp, so a token issued
      //   for another server, even by us, is refused;
      // - the expiry (exp): an expired token is refused.
      // A token without stockroom:read gets 403 insufficient_scope instead.
      // The token stops here: it is never sent on to Neon, Workers AI or a
      // webhook, which all use credentials of their own.
      const auth = createAuth(env);
      const resourceMetadataUrl = `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource/mcp`;
      const protectedMcp = requireMcpAuth(
        auth,
        async (req, claims) => {
          // Once per request: the company from the token, and the user's
          // membership and role from the database right now.
          // Then where the company's data lives (the tenant router reads the
          // tenants table). If that can't be read, no tool can run safely, so
          // the request stops here with a clear "try again", not a crash.
          let result: Awaited<ReturnType<typeof resolveTenant>>;
          try {
            result = await resolveTenant(env.DB, claims);
          } catch (error) {
            logFailure("resolveTenant", error);
            return Response.json(
              { error: "temporarily_unavailable", error_description: "Stockroom can't reach your company's data right now. Try again in a minute." },
              { status: 503, headers: { "Retry-After": "30" } },
            );
          }
          if ("refused" in result) {
            const { status, error, description } = result.refused;
            // A 401 tells the client to sign in again, and where to start.
            const headers: HeadersInit =
              status === 401
                ? {
                    "WWW-Authenticate": `Bearer error="${error}", error_description="${description}", scope="${FIRST_SCOPES.join(" ")}", resource_metadata="${resourceMetadataUrl}"`,
                  }
                : {};
            return Response.json({ error, error_description: description }, { status, headers });
          }
          const authInfo: AuthInfo = {
            token: req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "",
            clientId: typeof claims.azp === "string" ? claims.azp : "",
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
            expiresAt: claims.exp,
            // Lets the SDK's per-tool 403 point the client at the metadata.
            resourceMetadataUrl,
            extra: { tenant: result.ctx },
          };
          // events/subscribe, tasks/cancel and the like aren't tools, so the
          // SDK's per-tool check doesn't see them: checked here instead.
          const challenge = await methodScopeChallenge(req, authInfo.scopes, resourceMetadataUrl);
          if (challenge) return challenge;
          // One line per request: which client, which MCP method, and for a
          // tool call or a read, which tool or skill:// / ui:// URI. Never
          // arguments, results or other URIs. It is how `cf observability tail` shows
          // whether a client asked for skills at all (skills/list, skills/get,
          // resources/read of skill://...).
          console.log(JSON.stringify({ event: "mcp.request", org: result.ctx.orgId, client: authInfo.clientId, ...(await mcpCallOf(req)) }));
          // The tool and a digest of its arguments ride along with the tenant,
          // so a confirmation can be bound to them (src/confirm.ts).
          return handler.fetch(req, { authInfo: await withToolCall(req, authInfo) });
        },
        {
          resource: `${env.BETTER_AUTH_URL}/mcp`,
          issuer: `${env.BETTER_AUTH_URL}/api/auth`,
          requiredScopes: [SCOPE.read],
          challengeScopes: FIRST_SCOPES,
        },
      );
      const response = await protectedMcp(request);
      return response.status === 401 || response.status === 403 ? withPublicCors(response) : response;
    }

    return new Response("learn-mcp-step-20: the MCP endpoint is at /mcp", {
      status: 404,
    });
  },

  // Background work (steps 12 and 15): Cloudflare calls this with a batch of
  // messages from a queue this Worker consumes (cloudflare.config.ts). No user
  // is waiting and there is no token here: each message says whose work it
  // is, and the consumer checks rights again before it acts.
  // The queue's name ends in its role (src/queues.ts), so staging's and
  // production's queues reach the same consumers.
  async queue(batch) {
    const role = queueRole(batch.queue);
    if (role === "events") return consumeEventQueue(batch);
    if (role === "audit") return consumeAuditQueue(batch);
    await consumeImportQueues(batch);
  },
} satisfies ExportedHandler<Env>;
