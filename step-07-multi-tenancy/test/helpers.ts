import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env } from "cloudflare:workers";
import { callMcpAs } from "../src/index";
import type { Role, TenantContext } from "../src/tenant";

// Tests act as a tenant context, the same thing the /mcp route builds from a
// verified token (src/tenant.ts).
export type Identity = TenantContext;

// A new user in their own made-up company, unless a company is given.
export function newIdentity(role: Role = "admin", orgId = `org-${crypto.randomUUID()}`): Identity {
  return { userId: `user-${crypto.randomUUID()}`, orgId, role, tier: "shared", requestId: `test-${crypto.randomUUID()}` };
}

// An MCP client that talks to the server as `identity`, with no network.
// Each call makes a new client, standing in for a new request that may reach
// another copy of the Worker, so nothing can come from memory.
export async function connectAs(identity: Identity): Promise<Client> {
  const client = new Client({ name: "step-07-test", version: "1.0.0" });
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
