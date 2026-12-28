import { bearerAuthChallengeResponse, McpServer, OAuthError, OAuthErrorCode, requireScopes } from "@modelcontextprotocol/server";

// OAuth scopes (step 16): what a token may do, separate from who the user is.
//
// Two different checks, and every call needs both:
// - The SCOPE says what the user let this client app do when they connected
//   (consent). It travels in the token, so a token taken from one app is
//   only good for what that app was given. Checked here, before any tool
//   runs (requireScopes, below).
// - The ROLE says what the person may do in their company, read from the
//   database on every request (src/tenant.ts). A scope never makes a member
//   an admin: an admin tool still checks the role, even with the admin scope.
//
// Four scopes, from least to most power. A client first asks for the first
// three (FIRST_SCOPES); an admin tool answers 403 insufficient_scope naming
// stockroom:admin, and the client can come back with it (step-up).

export const SCOPE = {
  // Read your company's data: every read-only tool, the widgets, the skills,
  // events/poll, tasks/get. Every /mcp request needs it.
  read: "stockroom:read",
  // Change sales data: orders, drafts, reports, and updating or cancelling a task.
  write: "stockroom:write",
  // Send events to a webhook: data leaves this server for a URL the client
  // chooses, so it gets its own scope (SECURITY.md, risk 4).
  events: "stockroom:events",
  // Company administration: members, settings, playbook, policy documents,
  // bulk imports, publishing reports. Still only for admins (the role).
  admin: "stockroom:admin",
} as const;

export type Scope = (typeof SCOPE)[keyof typeof SCOPE];
export const STOCKROOM_SCOPES: Scope[] = [SCOPE.read, SCOPE.write, SCOPE.events, SCOPE.admin];

// What a client is asked for when it first connects (the 401's scope hint):
// everything but admin, plus offline_access so it gets a refresh token and
// the user isn't asked to sign in again every hour.
export const FIRST_SCOPES = ["offline_access", SCOPE.read, SCOPE.write, SCOPE.events];

// The one scope each tool needs. Every tool must be here: buildServer
// registers tools through requireToolScopes, which refuses a tool that isn't
// (so a new tool can't be added without deciding its scope), and
// test/scopes.test.ts checks this list against tools/list.
export const TOOL_SCOPES: Record<string, Scope> = {
  // Reading
  list_my_companies: SCOPE.read,
  get_company_settings: SCOPE.read,
  describe_schema: SCOPE.read,
  answer_business_question: SCOPE.read,
  compare_designs: SCOPE.read,
  list_orders: SCOPE.read,
  get_sales_summary: SCOPE.read,
  show_dashboard: SCOPE.read,
  open_order_form: SCOPE.read,
  search_sales_policy: SCOPE.read,
  find_products: SCOPE.read,
  view_draft: SCOPE.read,
  get_import_status: SCOPE.read,
  get_report_status: SCOPE.read,
  list_recent_events: SCOPE.read,
  get_my_plan: SCOPE.read,
  // Changing sales data
  create_order: SCOPE.write,
  add_to_draft: SCOPE.write,
  clear_draft: SCOPE.write,
  submit_draft: SCOPE.write,
  start_sales_report: SCOPE.write,
  generate_sales_report: SCOPE.write,
  // Running the company (and the role must be admin too)
  list_company_members: SCOPE.admin,
  update_company_settings: SCOPE.admin,
  update_company_playbook: SCOPE.admin,
  invite_member: SCOPE.admin,
  remove_member: SCOPE.admin,
  add_policy_document: SCOPE.admin,
  bulk_import_orders: SCOPE.admin,
  approve_report: SCOPE.admin,
  // Plans and payment (step 20): only owners and admins (the role) may start one.
  upgrade_plan: SCOPE.admin,
};

// The MCP methods that aren't tools and need more than stockroom:read. The
// SDK's per-tool check only covers tools/call (and resources/read and
// prompts/get), so these are checked in the /mcp route (src/index.ts).
export const METHOD_SCOPES: Record<string, Scope> = {
  "events/subscribe": SCOPE.events,
  "events/unsubscribe": SCOPE.events,
  "tasks/update": SCOPE.write,
  "tasks/cancel": SCOPE.write,
};

// Makes every tool registered on `server` declare its scope. requireScopes
// (MCP SDK v2) returns a check the SDK's HTTP transport runs BEFORE the tool:
// if the token's scopes don't include the tool's scope, the request ends
// with HTTP 403 and `WWW-Authenticate: Bearer error="insufficient_scope",
// scope="<the scope>"`, and the tool never runs.
export function requireToolScopes(server: McpServer): void {
  const register = server.registerTool.bind(server);
  // The SDK's registerTool is generic over each tool's schemas; this wrapper
  // only adds one config field, so it passes everything else through as is
  // (hence `any` for the config and the callback).
  server.registerTool = ((name: string, config: any, callback: any) => {
    const scope = TOOL_SCOPES[name];
    if (!scope) throw new Error(`The tool "${name}" has no scope: add it to TOOL_SCOPES in src/scopes.ts.`);
    return register(name, { ...config, scopeChallenge: requireScopes(scope) }, callback);
  }) as typeof server.registerTool;
}

// The JSON-RPC methods in a request body (one request, or a batch).
function methodsIn(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.flatMap((m) =>
    m && typeof m === "object" && typeof (m as { method?: unknown }).method === "string" ? [(m as { method: string }).method] : [],
  );
}

// The /mcp route's check for the methods in METHOD_SCOPES. It reads the
// JSON-RPC body itself, never the Mcp-Method header, which a client could set
// to anything. Returns the 403 to send, or null when the token is enough.
export async function methodScopeChallenge(request: Request, granted: readonly string[], resourceMetadataUrl: string): Promise<Response | null> {
  if (request.method !== "POST") return null;
  let body: unknown;
  try {
    body = await request.clone().json();
  } catch {
    return null; // not JSON: the MCP handler answers with a parse error
  }
  const missing = [...new Set(methodsIn(body).flatMap((method) => METHOD_SCOPES[method] ?? []))].filter((scope) => !granted.includes(scope));
  if (missing.length === 0) return null;
  return insufficientScope(missing, resourceMetadataUrl);
}

// A 403 a client can act on: insufficient_scope, the scopes to ask for, and
// where the sign-in metadata is (RFC 6750 and RFC 9728).
export function insufficientScope(scopes: string[], resourceMetadataUrl: string): Response {
  return bearerAuthChallengeResponse(
    new OAuthError(OAuthErrorCode.InsufficientScope, `This needs the ${scopes.join(" and ")} scope. Reconnect Stockroom and allow it.`),
    { requiredScopes: scopes, resourceMetadataUrl },
  );
}
