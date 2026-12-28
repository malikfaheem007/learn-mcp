import { describe, expect, it } from "vitest";
import { FIRST_SCOPES, METHOD_SCOPES, SCOPE, TOOL_SCOPES, insufficientScope, methodScopeChallenge } from "../../src/scopes";

// Which scope each tool and method needs (SECURITY.md, least privilege). That
// the list matches tools/list is checked over MCP in test/scopes.test.ts.

const METADATA = "https://stockroom.test/.well-known/oauth-protected-resource/mcp";
const post = (body: unknown) => new Request("https://stockroom.test/mcp", { method: "POST", body: JSON.stringify(body) });

describe("the scopes a client gets", () => {
  it("asks for everything but admin when a client first connects", () => {
    expect(FIRST_SCOPES).not.toContain(SCOPE.admin);
    expect(FIRST_SCOPES).toEqual(expect.arrayContaining([SCOPE.read, SCOPE.write, SCOPE.events]));
  });

  it("puts every tool that manages the company or its members behind admin", () => {
    for (const tool of ["invite_member", "remove_member", "list_company_members", "update_company_settings", "bulk_import_orders", "approve_report"]) {
      expect(TOOL_SCOPES[tool], tool).toBe(SCOPE.admin);
    }
  });

  it("keeps every read-only tool on read", () => {
    for (const tool of ["list_orders", "get_sales_summary", "view_draft", "get_report_status", "search_sales_policy"]) {
      expect(TOOL_SCOPES[tool], tool).toBe(SCOPE.read);
    }
  });

  it("puts webhooks on their own scope, because data leaves the server", () => {
    expect(METHOD_SCOPES["events/subscribe"]).toBe(SCOPE.events);
  });
});

describe("methodScopeChallenge", () => {
  it("lets a method through when the token has its scope", async () => {
    expect(await methodScopeChallenge(post({ method: "events/subscribe" }), [SCOPE.read, SCOPE.events], METADATA)).toBeNull();
  });

  it("lets a method that needs only read through", async () => {
    expect(await methodScopeChallenge(post({ method: "tools/list" }), [SCOPE.read], METADATA)).toBeNull();
  });

  it("answers 403 insufficient_scope, naming the missing scope", async () => {
    const response = await methodScopeChallenge(post({ method: "events/subscribe" }), [SCOPE.read], METADATA);
    expect(response?.status).toBe(403);
    const header = response!.headers.get("WWW-Authenticate") ?? "";
    expect(header).toContain('error="insufficient_scope"');
    expect(header).toContain(SCOPE.events);
    expect(header).toContain(METADATA);
  });

  it("checks every message of a batch, so one can't hide behind another", async () => {
    const response = await methodScopeChallenge(post([{ method: "tools/list" }, { method: "tasks/cancel" }]), [SCOPE.read], METADATA);
    expect(response?.status).toBe(403);
    expect(response!.headers.get("WWW-Authenticate")).toContain(SCOPE.write);
  });

  it("leaves a body that isn't JSON to the MCP handler", async () => {
    const garbage = new Request("https://stockroom.test/mcp", { method: "POST", body: "{not json" });
    expect(await methodScopeChallenge(garbage, [], METADATA)).toBeNull();
  });
});

describe("insufficientScope", () => {
  it("names each missing scope in the header", () => {
    const header = insufficientScope([SCOPE.admin, SCOPE.events], METADATA).headers.get("WWW-Authenticate") ?? "";
    expect(header).toContain(SCOPE.admin);
    expect(header).toContain(SCOPE.events);
  });
});
