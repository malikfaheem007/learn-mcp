import { Client, StreamableHTTPClientTransport, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { createAuth } from "../src/auth";
import { callMcpAs } from "../src/index";
import { STOCKROOM_SCOPES } from "../src/scopes";
import type { Role, TenantContext } from "../src/tenant";

// Tests act as a tenant context, the same thing the /mcp route builds from a
// verified token (src/tenant.ts).
export type Identity = TenantContext;

// A new user in their own made-up company, unless a company is given.
export function newIdentity(role: Role = "admin", orgId = `org-${crypto.randomUUID()}`): Identity {
  return { userId: `user-${crypto.randomUUID()}`, orgId, role, tier: "shared", database: "HYPERDRIVE", requestId: `test-${crypto.randomUUID()}` };
}

// An MCP client that talks to the server as `identity`, with no network.
// Each call makes a new client, standing in for a new request that may reach
// another copy of the Worker, so nothing can come from memory.
// The client connects the 2025 way (`initialize`) unless `versionNegotiation`
// asks for the 2026-07-28 era, where results also carry ttlMs and cacheScope.
export async function connectAs(
  identity: Identity,
  options: { versionNegotiation?: VersionNegotiationOptions } = {},
): Promise<Client> {
  const client = new Client({ name: "step-16-test", version: "1.0.0" }, options);
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (url, init) => {
      // A real client's HTTP stack sets Host; a Request built in a test does
      // not, and the handler rejects requests without one.
      const request = new Request(url, init);
      request.headers.set("Host", "localhost");
      return callMcpAs(identity, request);
    },
  });
  await client.connect(transport);
  return client;
}

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

// Calls a tool as `identity`, as Claude or ChatGPT would. Input the server
// rejects comes back as an error result, whether the SDK reports it as a
// result or throws.
export async function callTool(identity: Identity, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const client = await connectAs(identity);
  try {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: String(error) }] };
  }
}

export const textOf = (result: ToolResult): string => result.content.map((c) => c.text ?? "").join("\n");

// The confirmation token a destructive tool's first call hands out to a
// client without forms (step 16, src/confirm.ts), if it handed one out.
export const confirmationTokenOf = (result: ToolResult): string | undefined =>
  (result.structuredContent?.confirmation as { token?: string } | undefined)?.token;

// A destructive tool, called the way a model does once the user has agreed:
// the first call returns a confirmation token, the second sends it back.
// Tests that are about something else (the data, the role, the tenant) use
// this; test/confirm.test.ts tests the confirmation itself.
export async function callConfirmed(identity: Identity, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const first = await callTool(identity, name, args);
  const token = confirmationTokenOf(first);
  return token ? callTool(identity, name, { ...args, confirmation: token }) : first;
}

// ------------------------------------------- raw requests, as a Tasks client

// The SDK's test client doesn't know the Tasks extension: it refuses a
// tools/call result with resultType "task", and offers no tasks/get. So the
// task tests send JSON-RPC requests themselves, the way a 2026-07-28 client
// such as Claude does: every request carries the protocol version and the
// client's capabilities in its _meta, plus the standard Mcp-* headers.
export const PROTOCOL_2026 = "2026-07-28";
export type RpcAnswer = { result?: Record<string, unknown>; error?: { code: number; message: string } };

export async function rpcAs(
  identity: Identity,
  method: string,
  params: Record<string, unknown>,
  { tasks = true, events = false, elicitation }: { tasks?: boolean; events?: boolean; elicitation?: Elicitation } = {},
): Promise<RpcAnswer> {
  return rpcVia((request) => callMcpAs(identity, request), method, params, { tasks, events, elicitation });
}

// The same, with a real bearer token through the Worker's own sign-in check,
// as the cross-tenant suite calls.
export async function rpcWithToken(
  token: string,
  method: string,
  params: Record<string, unknown>,
  { elicitation }: { elicitation?: Elicitation } = {},
): Promise<RpcAnswer> {
  return rpcVia(
    (request) => {
      request.headers.set("Authorization", `Bearer ${token}`);
      return exports.default.fetch(request);
    },
    method,
    params,
    { tasks: true, events: true, elicitation },
  );
}

// Which elicitation the test client says it can show (step 16): forms, only
// URLs, or (undefined) none at all.
export type Elicitation = "form" | "url" | undefined;

// The extensions the test client says it supports: Tasks (step 14) and
// Events (step 15), and its elicitation.
type ClientExtensions = { tasks: boolean; events: boolean; elicitation?: Elicitation };

async function rpcVia(
  send: (request: Request) => Promise<Response>,
  method: string,
  params: Record<string, unknown>,
  { tasks, events, elicitation }: ClientExtensions,
): Promise<RpcAnswer> {
  const extensions = {
    ...(tasks ? { "io.modelcontextprotocol/tasks": {} } : {}),
    ...(events ? { "io.modelcontextprotocol/events": {} } : {}),
  };
  const capabilities = {
    ...(tasks || events ? { extensions } : {}),
    ...(elicitation ? { elicitation: { [elicitation]: {} } } : {}),
  };
  const body = {
    jsonrpc: "2.0",
    id: 1,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_2026,
        "io.modelcontextprotocol/clientInfo": { name: "step-16-task-test", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": capabilities,
      },
    },
  };
  const headers = new Headers({
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_2026,
    "Mcp-Method": method,
  });
  // Mcp-Name mirrors the tool's or event's name, or the task's ID for tasks/*.
  const name = params.name ?? params.taskId;
  if (typeof name === "string") headers.set("Mcp-Name", name);
  const response = await send(new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify(body) }));
  const text = await response.text();
  // The answer comes as plain JSON or as one server-sent event.
  const json = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)) as RpcAnswer & { id?: unknown })
        .find((message) => message.id === 1)
    : (JSON.parse(text) as RpcAnswer);
  if (!json) throw new Error(`No answer to ${method}: HTTP ${response.status} ${text.slice(0, 300)}`);
  return { result: json.result, error: json.error };
}

// Adds a user, a company and their membership straight into the test D1
// database, the same rows Better Auth writes on sign-up.
export async function addMember(identity: Identity, name: string, email: string): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`,
    ).bind(identity.userId, name, email, now, now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`,
    ).bind(identity.orgId, `Company ${identity.orgId}`, identity.orgId, now),
    env.DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`,
    ).bind(crypto.randomUUID(), identity.orgId, identity.userId, identity.role, now),
  ]);
}

// ------------------------------------------------ real tokens through /mcp

// A user who really is in the sign-in database.
export async function signedUp(role: Identity["role"], orgId?: string): Promise<Identity> {
  const who = newIdentity(role, orgId);
  await addMember(who, `Tenant ${role}`, `${who.userId}@example.com`);
  return who;
}

// An access token for /mcp, like the one consent issues. `claims` can leave
// out or change the company to build tokens the server must refuse.
export async function tokenFor(claims: Record<string, unknown>): Promise<string> {
  const auth = createAuth(env);
  const { baseURL } = await auth.$context;
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        iss: baseURL,
        aud: "http://localhost/mcp",
        azp: "https://client.example/oauth/client.json",
        scope: ["openid", "offline_access", ...STOCKROOM_SCOPES].join(" "),
        iat: now,
        exp: now + 300,
        ...claims,
      },
    },
  });
  return token;
}
export const tokenOf = (who: Identity) => tokenFor({ sub: who.userId, org_id: who.orgId });

// Calls a tool through the real /mcp route with a bearer token, as Claude
// would. A refused request comes back as an error result.
export async function callWithToken(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const client = new Client({ name: "step-16-token-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (url, init) => {
      const request = new Request(url, init);
      request.headers.set("Host", "localhost");
      request.headers.set("Authorization", `Bearer ${token}`);
      return exports.default.fetch(request);
    },
  });
  try {
    await client.connect(transport);
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  } catch (error) {
    return { isError: true, content: [{ type: "text", text: String(error) }] };
  }
}

// callConfirmed, with a real bearer token through /mcp.
export async function callWithTokenConfirmed(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const first = await callWithToken(token, name, args);
  const confirmation = confirmationTokenOf(first);
  return confirmation ? callWithToken(token, name, { ...args, confirmation }) : first;
}

// ------------------------------------------------- a browser on the pages

// A browser on this server's pages: keeps its cookies between requests, and
// sends the Origin Better Auth checks on every POST that carries a cookie.
export function browser() {
  const cookies = new Map<string, string>();
  return async (path: string, body?: unknown): Promise<Response> => {
    const headers = new Headers({ Host: "localhost", Origin: "http://localhost" });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (cookies.size > 0) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await exports.default.fetch(
      new Request(`http://localhost${path}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    );
    for (const line of response.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  };
}

// Someone who creates an account on the /invitations page.
export async function signUpInBrowser(email: string) {
  const send = browser();
  const res = await send("/api/auth/sign-up/email", { name: "Invited Person", email, password: "a-long-test-password" });
  expect(res.status, await res.clone().text()).toBe(200);
  const user = await env.DB.prepare("SELECT id FROM user WHERE email = ?").bind(email).first<{ id: string }>();
  return { send, userId: user!.id };
}
