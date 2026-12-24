import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { FIRST_SCOPES, METHOD_SCOPES, SCOPE, STOCKROOM_SCOPES, TOOL_SCOPES } from "../src/scopes";
import { callWithToken, connectAs, PROTOCOL_2026, signedUp, textOf, tokenFor } from "./helpers";

// Step 16, prompt 3: every request's token is checked (signature, issuer,
// audience, expiry), every tool and method needs its own OAuth scope, the
// role is still checked in the database, and the user's token never leaves
// the server (SECURITY.md, risks 3 and 12).

const METADATA = "http://localhost/.well-known/oauth-protected-resource/mcp";

// One JSON-RPC request to the real /mcp route with a bearer token, the way a
// 2026-07-28 client sends it, returning the raw HTTP answer so a test can
// read its status and WWW-Authenticate header.
function post(token: string | null, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_2026,
      "Mcp-Method": method,
      ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_2026,
          "io.modelcontextprotocol/clientInfo": { name: "step-18-scope-test", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {}, "io.modelcontextprotocol/events": {} } },
        },
      },
    }),
  });
  return exports.default.fetch(request);
}

// A token for `who` that carries exactly `scopes`.
const tokenWith = (who: { userId: string; orgId: string }, scopes: string[]) =>
  tokenFor({ sub: who.userId, org_id: who.orgId, scope: scopes.join(" ") });

// Every Stockroom scope but one.
const allBut = (scope: string) => ["openid", ...STOCKROOM_SCOPES.filter((s) => s !== scope)];

// What a 403 insufficient_scope must say: the error, the scope to ask for,
// and where the sign-in metadata is.
function expectInsufficientScope(res: Response, scope: string) {
  expect(res.status).toBe(403);
  const challenge = res.headers.get("WWW-Authenticate") ?? "";
  expect(challenge).toContain('error="insufficient_scope"');
  expect(challenge).toContain(`scope="${scope}"`);
  expect(challenge).toContain(`resource_metadata="${METADATA}"`);
}

describe("the token on every request: signature, issuer, audience, expiry", () => {
  it("answers 401 with no token, naming the metadata and the scopes to ask for first", async () => {
    const res = await post(null, "tools/list");
    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain(`resource_metadata="${METADATA}"`);
    expect(challenge).toContain(`scope="${FIRST_SCOPES.join(" ")}"`);
    // Admin isn't asked for up front: a client steps up to it when needed.
    expect(FIRST_SCOPES).not.toContain(SCOPE.admin);
  });

  it("accepts a good token", async () => {
    const who = await signedUp("member");
    const res = await post(await tokenWith(who, [SCOPE.read]), "tools/list");
    expect(res.status).toBe(200);
  });

  it("refuses a token issued for another server (audience) with 401", async () => {
    const who = await signedUp("member");
    for (const aud of ["http://localhost/other-mcp", "https://another-server.example/mcp", "http://localhost/api/auth"]) {
      const token = await tokenFor({ sub: who.userId, org_id: who.orgId, aud });
      expect((await post(token, "tools/list")).status, aud).toBe(401);
    }
  });

  it("refuses a token from another issuer with 401", async () => {
    const who = await signedUp("member");
    for (const iss of ["https://evil.example/api/auth", "http://localhost", "http://localhost/api/auth/"]) {
      const token = await tokenFor({ sub: who.userId, org_id: who.orgId, iss });
      expect((await post(token, "tools/list")).status, iss).toBe(401);
    }
  });

  it("refuses an expired token with 401", async () => {
    const who = await signedUp("member");
    const now = Math.floor(Date.now() / 1000);
    const token = await tokenFor({ sub: who.userId, org_id: who.orgId, iat: now - 7200, exp: now - 3600 });
    expect((await post(token, "tools/list")).status).toBe(401);
  });

  it("refuses a token signed by someone else, or tampered with, with 401", async () => {
    const who = await signedUp("member");
    const good = await tokenWith(who, STOCKROOM_SCOPES);
    const [header, payload] = good.split(".");
    // The same claims with a made-up signature, and our signature on changed claims.
    const forged = `${header}.${payload}.${btoa("not our signature").replace(/=+$/, "")}`;
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const changed = btoa(JSON.stringify({ ...claims, org_id: "org-someone-else" })).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const tampered = `${header}.${changed}.${good.split(".")[2]}`;
    for (const token of [forged, tampered, "not-a-token"]) expect((await post(token, "tools/list")).status).toBe(401);
  });

  it("answers 403 insufficient_scope when the token lacks stockroom:read, or has no scope at all", async () => {
    const who = await signedUp("member");
    expectInsufficientScope(await post(await tokenWith(who, ["openid", SCOPE.write]), "tools/list"), SCOPE.read);
    const none = await tokenFor({ sub: who.userId, org_id: who.orgId, scope: undefined });
    expectInsufficientScope(await post(none, "tools/list"), SCOPE.read);
  });
});

describe("one scope for every tool (requireScopes)", () => {
  it("names a scope for exactly the tools the server lists", async () => {
    const client = await connectAs(await signedUp("admin"));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("gives read-only tools stockroom:read, and nothing that changes data", async () => {
    const client = await connectAs(await signedUp("admin"));
    const { tools } = await client.listTools();
    for (const tool of tools) {
      if (TOOL_SCOPES[tool.name] === SCOPE.read) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }
  });

  it("refuses each tool with 403 insufficient_scope naming its scope, before the tool runs", { timeout: 120_000 }, async () => {
    const who = await signedUp("admin");
    for (const [tool, scope] of Object.entries(TOOL_SCOPES)) {
      const res = await post(await tokenWith(who, allBut(scope)), "tools/call", { name: tool, arguments: {} });
      expectInsufficientScope(res, scope);
    }
  });

  it("lets a read-only token read, and stops it at the first write", async () => {
    const who = await signedUp("admin");
    const token = await tokenWith(who, [SCOPE.read]);
    const read = await post(token, "tools/call", { name: "get_company_settings", arguments: {} });
    expect(read.status).toBe(200);
    expectInsufficientScope(await post(token, "tools/call", { name: "create_order", arguments: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] } }), SCOPE.write);
    expectInsufficientScope(await post(token, "tools/call", { name: "invite_member", arguments: { email: "x@example.com", role: "admin" } }), SCOPE.admin);
  });

  it("never makes a member an admin: the admin scope still needs the admin role in the database", async () => {
    const member = await signedUp("member");
    const result = await callWithToken(await tokenWith(member, ["openid", ...STOCKROOM_SCOPES]), "list_company_members");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Not allowed (403)");
  });
});

describe("methods that aren't tools", () => {
  it("refuses each with 403 insufficient_scope naming its scope", async () => {
    const who = await signedUp("admin");
    for (const [method, scope] of Object.entries(METHOD_SCOPES)) {
      expectInsufficientScope(await post(await tokenWith(who, allBut(scope)), method, { taskId: crypto.randomUUID() }), scope);
    }
  });

  it("goes by the JSON-RPC body, not the Mcp-Method header a client can set to anything", async () => {
    const who = await signedUp("admin");
    const res = await post(await tokenWith(who, [SCOPE.read]), "tasks/cancel", { taskId: crypto.randomUUID() }, { "Mcp-Method": "tasks/get" });
    expectInsufficientScope(res, SCOPE.write);
  });

  it("lets them through with the scope: the method's own answer comes back, not a 403", async () => {
    const who = await signedUp("admin");
    const res = await post(await tokenWith(who, [SCOPE.read, SCOPE.write]), "tasks/cancel", { taskId: crypto.randomUUID() });
    expect(res.status).not.toBe(403);
  });
});

describe("discovery", () => {
  it("lists the four scopes in the authorization server's metadata", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/.well-known/oauth-authorization-server/api/auth", { headers: { Host: "localhost" } }));
    const metadata = await res.json<{ scopes_supported?: string[] }>();
    for (const scope of STOCKROOM_SCOPES) expect(metadata.scopes_supported).toContain(scope);
  });
});

describe("no token passthrough", () => {
  it("never sends the user's token to another service", async () => {
    const who = await signedUp("admin");
    const token = await tokenWith(who, ["openid", ...STOCKROOM_SCOPES]);
    // Records every request the Worker makes, and answers each with an error,
    // so nothing leaves the test.
    const outgoing: { url: string; text: string }[] = [];
    const web = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      outgoing.push({ url: request.url, text: `${[...request.headers].join(" ")} ${await request.clone().text()}` });
      return new Response("unavailable", { status: 503 });
    });
    try {
      // A webhook subscription makes the Worker look up the receiver's
      // address (DNS over HTTPS) before anything else.
      await post(token, "events/subscribe", {
        name: "order.created",
        arguments: {},
        delivery: { mode: "webhook", url: "https://hooks.receiver.dev/mcp/events", secret: `whsec_${btoa("x".repeat(32))}` },
      });
      await post(token, "tools/call", { name: "get_sales_summary", arguments: { group_by: "month" } });
    } finally {
      web.mockRestore();
    }
    expect(outgoing.length).toBeGreaterThan(0);
    for (const request of outgoing) expect(request.text, request.url).not.toContain(token);
    // And the Worker's own secret never goes out either.
    for (const request of outgoing) expect(request.text, request.url).not.toContain(env.BETTER_AUTH_SECRET);
  });
});
