import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { envelopeOf, isAdmin, resolveTenant, resumeAsService, resumeTenant, SERVICES, TenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant";
import { callTool, callWithToken, connectAs, newIdentity, signedUp, textOf, tokenFor, tokenOf } from "./helpers";

// The tenant module (src/tenant.ts): one tenant context per request, built
// from the verified token and the membership table.
//
// The tests in "real tokens" send real access tokens, signed with the
// server's own key by Better Auth (signJWT runs only inside the server, it
// has no HTTP route), through the real /mcp route: the same signature,
// issuer, audience and expiry checks Claude's and ChatGPT's tokens pass.


// Sends one request to the real Worker with a bearer token.
function postMcp(token: string): Promise<Response> {
  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  return exports.default.fetch(request);
}

// ------------------------------------------------------------ real tokens

describe("who is calling: real tokens through /mcp", () => {
  it("lets a member's token in, acting for the company in the token", async () => {
    const admin = await signedUp("admin");
    const result = await callWithToken(await tokenOf(admin), "list_company_members");
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.members).toEqual([{ name: "Tenant admin", email: `${admin.userId}@example.com`, role: "admin" }]);
  });

  it("refuses a removed member's token on the very next call (403), long before it expires", async () => {
    const member = await signedUp("member");
    const token = await tokenOf(member);
    // Before: the token gets in, and the tool answers as for any member.
    expect(textOf(await callWithToken(token, "list_company_members"))).toContain('your role is "member"');

    await env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(member.userId).run();

    const refused = await postMcp(token);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "forbidden" });
  });

  it("stops a demoted admin's token from using an admin tool, though the token still says nothing new", async () => {
    const admin = await signedUp("admin");
    const token = await tokenOf(admin);
    expect((await callWithToken(token, "list_company_members")).isError).toBeFalsy();

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(admin.userId).run();

    const result = await callWithToken(token, "list_company_members");
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Not allowed (403): only company admins can list members, and your role is "member"');
  });

  it("refuses a token for a company the user doesn't belong to (403)", async () => {
    const user = await signedUp("admin");
    const otherCompany = await signedUp("admin");
    const refused = await postMcp(await tokenFor({ sub: user.userId, org_id: otherCompany.orgId }));
    expect(refused.status).toBe(403);
  });

  it("refuses a token that names no company (401), pointing the client at sign-in", async () => {
    const user = await signedUp("admin");
    const refused = await postMcp(await tokenFor({ sub: user.userId }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    expect(refused.headers.get("WWW-Authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
  });
});

// ------------------------------------------- no company or user as input

describe("no tool takes a company or a user from its arguments", () => {
  it("defines no such argument on any tool, and refuses arguments a tool doesn't define", async () => {
    const { tools } = await (await connectAs(newIdentity("admin"))).listTools();
    expect(tools.length).toBe(29);
    for (const tool of tools) {
      const properties = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
      expect(properties.filter((p) => /org|company|tenant|user/i.test(p)), tool.name).toEqual([]);
      expect(tool.inputSchema.additionalProperties, `${tool.name} accepts arguments it doesn't define`).toBe(false);
    }
  });

  it.each([
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["update_company_settings", { currency: "USD" }],
    ["update_company_playbook", { monthly_target: 100000 }],
    ["invite_member", { email: "someone@example.com" }],
    ["remove_member", { email: "someone@example.com" }],
    ["describe_schema", {}],
    ["answer_business_question", { question: "order_summary" }],
    ["compare_designs", { question: "customer_cities" }],
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "month" }],
    ["show_dashboard", { title: "Q", period: { from: "2026-01", to: "2026-03" }, panels: [{ metric: "revenue" }] }],
    ["create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] }],
    ["search_sales_policy", { question: "How much discount can a new customer get?" }],
    ["find_products", { description: "something sweet to drink" }],
    ["add_policy_document", { document_id: "delivery", text: "# Delivery rules\n\n1. Orders confirmed before noon ship the same day.\n2. Delivery is free above 50 cartons." }],
    // The draft tools: the draft's object is named from the verified user,
    // so a user_id argument must not be able to point it at someone else's.
    ["add_to_draft", { lines: [{ product_id: 1, quantity: 1 }] }],
    ["view_draft", {}],
    ["clear_draft", {}],
    ["submit_draft", {}],
    ["bulk_import_orders", { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-01,someone@example.com,Tea,1,10" }],
    ["get_import_status", {}],
    ["start_sales_report", { year: 2025 }],
    ["get_report_status", {}],
    ["approve_report", { run_id: "00000000-0000-4000-8000-000000000000" }],
    ["generate_sales_report", { from: "2025-01", to: "2025-02" }],
    ["list_recent_events", {}],
    ["upgrade_plan", { plan: "pro" }],
    ["get_my_plan", {}],
  ])("%s refuses an org_id or user_id that names another company", async (tool, args) => {
    const caller = newIdentity("admin");
    const other = newIdentity("admin");
    for (const extra of [{ org_id: other.orgId }, { user_id: other.userId }]) {
      const result = await callTool(caller, tool, { ...args, ...extra });
      expect(result.isError, `${tool} accepted ${JSON.stringify(extra)}`).toBe(true);
      expect(textOf(result)).toContain(Object.keys(extra)[0]!);
    }
  });
});

// ------------------------------------------------------------ resolveTenant

describe("resolveTenant", () => {
  it("builds one frozen context: company from the token, role from the database", async () => {
    const admin = await signedUp("admin");
    const result = await resolveTenant(env.DB, { sub: admin.userId, org_id: admin.orgId }, "req-1");
    expect(result).toEqual({ ctx: { orgId: admin.orgId, userId: admin.userId, role: "admin", tier: "shared", database: "HYPERDRIVE", requestId: "req-1" } });
    if (!("ctx" in result)) throw new Error("refused");
    expect(Object.isFrozen(result.ctx)).toBe(true);
    expect(isAdmin(result.ctx)).toBe(true);
  });

  it("gives a fresh request ID to every request", async () => {
    const admin = await signedUp("admin");
    const claims = { sub: admin.userId, org_id: admin.orgId };
    const [a, b] = await Promise.all([resolveTenant(env.DB, claims), resolveTenant(env.DB, claims)]);
    if (!("ctx" in a) || !("ctx" in b)) throw new Error("refused");
    expect(a.ctx.requestId).not.toBe(b.ctx.requestId);
  });

  it("gives no rights to a role it doesn't know", async () => {
    const odd = await signedUp("member");
    await env.DB.prepare("UPDATE member SET role = 'superadmin' WHERE userId = ?").bind(odd.userId).run();
    expect(await resolveTenant(env.DB, { sub: odd.userId, org_id: odd.orgId })).toMatchObject({ refused: { status: 403 } });
  });

  it("refuses IDs that aren't Better Auth's shape (401)", async () => {
    expect(await resolveTenant(env.DB, { sub: "user-1", org_id: "org:other:settings" })).toMatchObject({ refused: { status: 401 } });
    expect(await resolveTenant(env.DB, { sub: "user-1", org_id: 42 })).toMatchObject({ refused: { status: 401 } });
  });
});

// ------------------------------------------------------------------ helpers

describe("tenantKey", () => {
  const a = newIdentity("member");
  const b = newIdentity("member");

  it("puts the company first: org:<orgId>:...", () => {
    expect(tenantKey(a, "settings")).toBe(`org:${a.orgId}:settings`);
    expect(tenantKey(a, "cache", "orders", "page-2")).toBe(`org:${a.orgId}:cache:orders:page-2`);
  });

  it("never gives two companies the same key", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses a key with nothing after the company, and parts that could fake another company's key", () => {
    expect(() => tenantKey(a)).toThrow(/at least one part/);
    for (const bad of ["", ":", `x:org:${b.orgId}`, "a b", "../settings"]) {
      expect(() => tenantKey(a, bad), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("tenantObjectName", () => {
  it("names a user's Durable Object org:<orgId>:user:<userId>, and a company's org:<orgId>", () => {
    const who = newIdentity("member");
    expect(tenantObjectName(who)).toBe(`org:${who.orgId}:user:${who.userId}`);
    expect(tenantObjectName(who, "company")).toBe(`org:${who.orgId}`);
  });

  it("gives two users of one company different objects, and the same user in two companies too", () => {
    const one = newIdentity("member");
    const two = newIdentity("member", one.orgId);
    const sameUserElsewhere = { ...one, orgId: `org-${crypto.randomUUID()}` };
    expect(new Set([tenantObjectName(one), tenantObjectName(two), tenantObjectName(sameUserElsewhere)]).size).toBe(3);
  });
});

describe("TenantEnvelope", () => {
  it("carries exactly the company, the user and the request, and survives a trip as JSON", () => {
    const who = newIdentity("admin");
    const envelope = envelopeOf(who);
    expect(envelope).toEqual({ orgId: who.orgId, userId: who.userId, requestId: who.requestId });
    // A queue message or a Workflow's params arrive as JSON.
    expect(TenantEnvelope.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
  });

  it("refuses an envelope with anything else in it, such as a role to trust later", () => {
    const who = newIdentity("admin");
    expect(TenantEnvelope.safeParse({ ...envelopeOf(who), role: "admin" }).success).toBe(false);
    expect(TenantEnvelope.safeParse({ orgId: who.orgId }).success).toBe(false);
  });

  it("is re-checked when the work runs: the current role, or nothing once the user has left", async () => {
    const admin = await signedUp("admin");
    const envelope = envelopeOf(admin);
    expect(await resumeTenant(env.DB, envelope)).toEqual({ ...admin, tier: "shared", database: "HYPERDRIVE" });

    await env.DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(admin.userId).run();
    expect((await resumeTenant(env.DB, envelope))?.role).toBe("member");

    await env.DB.prepare("DELETE FROM member WHERE userId = ?").bind(admin.userId).run();
    expect(await resumeTenant(env.DB, envelope)).toBeNull();

    expect(await resumeTenant(env.DB, { orgId: "x" })).toBeNull();
  });

  it("still names the company for the server's own bookkeeping, as a named service with no user and no role", async () => {
    const left = newIdentity("admin");
    expect(await resumeTenant(env.DB, envelopeOf(left))).toBeNull();
    const service = await resumeAsService("import-dead-letter", envelopeOf(left));
    expect(service).toEqual({ orgId: left.orgId, database: "HYPERDRIVE", actor: "service:import-dead-letter" });
    // No user and no role: it can never pass an admin check.
    expect(isAdmin(service as never)).toBe(false);
    expect(Object.isFrozen(service)).toBe(true);
    expect(await resumeAsService("import-dead-letter", { ...envelopeOf(left), role: "admin" })).toBeNull();
    // Each service says what it may do.
    for (const what of Object.values(SERVICES)) expect(what.length).toBeGreaterThan(10);
  });
});
