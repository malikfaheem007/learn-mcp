import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { resolveIdentity } from "../src/index";
import { addMember, connectAs, newIdentity } from "./helpers";

// Sends a request to the real Worker, the way Claude or ChatGPT would.
function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const request = new Request(`http://localhost${path}`, init);
  request.headers.set("Host", "localhost");
  return exports.default.fetch(request);
}

const toolsList = (headers: Record<string, string> = {}) =>
  workerFetch("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

describe("signing in", () => {
  it("answers 401 with a pointer to the sign-in metadata when there is no token", async () => {
    const res = await toolsList();
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("answers 401 for a token it did not issue", async () => {
    const res = await toolsList({ Authorization: "Bearer not-a-real-token" });
    expect(res.status).toBe(401);
  });

  it("publishes the discovery documents clients look for", async () => {
    const prm = await (await workerFetch("/.well-known/oauth-protected-resource/mcp")).json<Record<string, unknown>>();
    expect(prm.resource).toBe("http://localhost/mcp");
    expect(prm.authorization_servers).toEqual(["http://localhost/api/auth"]);

    const as = await (await workerFetch("/.well-known/oauth-authorization-server/api/auth")).json<Record<string, unknown>>();
    expect(as.client_id_metadata_document_supported).toBe(true);
    // Dynamic Client Registration is off.
    expect(as.registration_endpoint).toBeUndefined();
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });
});

describe("who is calling", () => {
  it("takes the role from the membership table on every request", async () => {
    const admin = newIdentity("admin");
    await addMember(admin, "Ali", `ali-${admin.userId}@example.com`);
    const claims = { sub: admin.userId, org_id: admin.orgId };
    expect(await resolveIdentity(env.DB, claims)).toEqual(admin);

    // Demoted: the next request sees the new role, whatever the token says.
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(admin.userId).run();
    expect((await resolveIdentity(env.DB, claims))?.role).toBe("member");

    // Removed from the company: no identity, so /mcp refuses with 403.
    await env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(admin.userId).run();
    expect(await resolveIdentity(env.DB, claims)).toBeNull();
  });

  it("refuses a token for a company the user does not belong to", async () => {
    const user = newIdentity("admin");
    await addMember(user, "Sara", `sara-${user.userId}@example.com`);
    expect(await resolveIdentity(env.DB, { sub: user.userId, org_id: "org-someone-else" })).toBeNull();
    expect(await resolveIdentity(env.DB, { sub: user.userId })).toBeNull();
  });
});

describe("the notes from steps 2 to 4 are gone", () => {
  it("offers no notes tools, resources or prompts any more", async () => {
    const client = await connectAs(newIdentity());
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("list_company_members");
    expect(names.filter((name) => name.includes("note"))).toEqual([]);
  });
});

describe("list_company_members (admins only)", () => {
  it("lists the company's members for an admin", async () => {
    const admin = newIdentity("admin");
    const member = newIdentity("member", admin.orgId);
    const outsider = newIdentity("admin");
    await addMember(admin, "Admin Ali", `admin-${admin.userId}@example.com`);
    await addMember(member, "Member Sara", `member-${member.userId}@example.com`);
    await addMember(outsider, "Outsider", `out-${outsider.userId}@example.com`);

    const result = await (await connectAs(admin)).callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBeFalsy();
    const { members } = result.structuredContent as { members: { name: string; role: string }[] };
    expect(members).toEqual([
      expect.objectContaining({ name: "Admin Ali", role: "admin" }),
      expect.objectContaining({ name: "Member Sara", role: "member" }),
    ]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const member = newIdentity("member");
    const result = await (await connectAs(member)).callTool({ name: "list_company_members", arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as { text: string }[])[0]?.text ?? "";
    expect(text).toContain("403");
    expect(text).toContain("only company admins");
  });
});
