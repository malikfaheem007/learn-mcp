import type { ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { bindingOf, confirmationCodec, toolCallOf } from "../../src/confirm";

// The sealed confirmation (SECURITY.md, risk 2) without the database: what a
// sealed state is bound to, and that the codec refuses it for anyone or
// anything else. test/confirm.test.ts checks the same through real tool calls.

type Who = { orgId: string; userId: string };
const ALICE: Who = { orgId: "org-a", userId: "user-alice" };
const BOB: Who = { orgId: "org-a", userId: "user-bob" }; // same company, another user
const OTHER_COMPANY: Who = { orgId: "org-b", userId: "user-alice" };

// A tools/call request body, as a client sends it.
const call = (name: string, args: Record<string, unknown>) =>
  new Request("https://stockroom.test/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });

// The request context the codec binds to, for this user and this call.
async function contextOf(who: Who, name: string, args: Record<string, unknown>): Promise<ServerContext> {
  const extra = { tenant: who, call: await toolCallOf(call(name, args)) };
  return { mcpReq: { method: "tools/call" }, http: { authInfo: { extra } } } as unknown as ServerContext;
}

const sealed = { mode: "token" as const, tool: "remove_member", word: "sara@example.com", nonce: "n-1" };
const ARGS = { email: "sara@example.com" };

describe("toolCallOf", () => {
  it("gives the same digest whatever order the arguments come in", async () => {
    const a = await toolCallOf(call("update_company_settings", { currency: "PKR", target: { monthly: 5, yearly: 60 } }));
    const b = await toolCallOf(call("update_company_settings", { target: { yearly: 60, monthly: 5 }, currency: "PKR" }));
    expect(a).toEqual(b);
  });

  it("leaves `confirmation` out, so the second call of the fallback matches the first", async () => {
    const first = await toolCallOf(call("remove_member", ARGS));
    const second = await toolCallOf(call("remove_member", { ...ARGS, confirmation: "token" }));
    expect(second).toEqual(first);
  });

  it("gives a different digest when one argument changes", async () => {
    const a = await toolCallOf(call("remove_member", ARGS));
    const b = await toolCallOf(call("remove_member", { email: "ali@example.com" }));
    expect(a!.argsDigest).not.toBe(b!.argsDigest);
  });

  it("gives nothing for a request that isn't a single tools/call", async () => {
    expect(await toolCallOf(new Request("https://stockroom.test/mcp"))).toBeUndefined();
    const list = new Request("https://stockroom.test/mcp", { method: "POST", body: JSON.stringify({ method: "tools/list" }) });
    expect(await toolCallOf(list)).toBeUndefined();
    const garbage = new Request("https://stockroom.test/mcp", { method: "POST", body: "{not json" });
    expect(await toolCallOf(garbage)).toBeUndefined();
  });
});

describe("the sealed confirmation", () => {
  it("is accepted for the same company, user, tool and arguments", async () => {
    const ctx = await contextOf(ALICE, "remove_member", ARGS);
    const state = await confirmationCodec().mint(sealed, ctx);
    await expect(confirmationCodec().verify(state, ctx)).resolves.toMatchObject({ tool: "remove_member", word: "sara@example.com" });
  });

  it.each([
    ["another user in the same company", BOB, "remove_member", ARGS],
    ["the same user in another company", OTHER_COMPANY, "remove_member", ARGS],
    ["another tool", ALICE, "invite_member", ARGS],
    ["changed arguments", ALICE, "remove_member", { email: "ali@example.com" }],
  ])("is refused for %s", async (_why, who, name, args) => {
    const state = await confirmationCodec().mint(sealed, await contextOf(ALICE, "remove_member", ARGS));
    await expect(confirmationCodec().verify(state, await contextOf(who as Who, name as string, args))).rejects.toThrow();
  });

  it("is refused once it has expired", async () => {
    const ctx = await contextOf(ALICE, "remove_member", ARGS);
    const state = await confirmationCodec(-1).mint(sealed, ctx);
    await expect(confirmationCodec().verify(state, ctx)).rejects.toThrow();
  });

  it("is refused when one character of it is changed", async () => {
    const ctx = await contextOf(ALICE, "remove_member", ARGS);
    const state = await confirmationCodec().mint(sealed, ctx);
    const i = Math.floor(state.length / 2);
    const tampered = `${state.slice(0, i)}${state[i] === "A" ? "B" : "A"}${state.slice(i + 1)}`;
    await expect(confirmationCodec().verify(tampered, ctx)).rejects.toThrow();
  });

  it("can't be made or checked without a verified user and call (fails closed)", () => {
    expect(() => bindingOf({ mcpReq: { method: "tools/call" }, http: { authInfo: { extra: {} } } } as unknown as ServerContext)).toThrow();
  });
});
