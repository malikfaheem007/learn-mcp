import type { ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { bindingOf, confirmationCodec, CONFIRM_KEY, toolCallOf } from "../src/confirm";
import {
  addMember,
  callTool,
  callWithToken,
  confirmationTokenOf,
  connectAs,
  newIdentity,
  rpcAs,
  rpcWithToken,
  signedUp,
  textOf,
  tokenOf,
  type Elicitation,
  type Identity,
  type RpcAnswer,
  type ToolResult,
} from "./helpers";

// Confirmations for destructive and irreversible tools (step 16,
// src/confirm.ts). Most tests use remove_member, which touches only the D1
// sign-in database, and invite_member as admin, which can be tried twice
// with the same arguments (to show a confirmation works only once).

// ------------------------------------------------------------ helpers

// An admin, and a member of the same company they can remove.
async function adminWithMember(): Promise<{ admin: Identity; email: string; memberId: string }> {
  const admin = await signedUp("admin");
  const member = newIdentity("member", admin.orgId);
  const email = `sara-${member.userId}@example.com`;
  await addMember(member, "Sara Khan", email);
  return { admin, email, memberId: member.userId };
}

const isMember = async (orgId: string, userId: string) =>
  (await env.DB.prepare("SELECT count(*) AS n FROM member WHERE organizationId = ? AND userId = ?").bind(orgId, userId).first<{ n: number }>())!.n === 1;

const pendingAdminInvites = async (orgId: string, email: string) =>
  (await env.DB.prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ? AND email = ? AND role = 'admin' AND status = 'pending'")
    .bind(orgId, email)
    .first<{ n: number }>())!.n;

// A tools/call from a 2026-07-28 client that can show forms.
const callAs = (who: Identity, name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}, elicitation: Elicitation = "form") =>
  rpcAs(who, "tools/call", { name, arguments: args, ...extra }, { elicitation });

// The form's answer, as the client sends it back.
const typed = (text: string) => ({ inputResponses: { [CONFIRM_KEY]: { action: "accept", content: { confirm_text: text } } } });

type Asked = {
  resultType: string;
  requestState: string;
  inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: { properties: Record<string, Record<string, unknown>> } } }>;
};

// The first round: the tool must ask, not act.
function askedOf(answer: RpcAnswer): Asked {
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  const result = answer.result as unknown as Asked;
  expect(result.resultType, JSON.stringify(result)).toBe("input_required");
  expect(typeof result.requestState).toBe("string");
  return result;
}

const toolResult = (answer: RpcAnswer): ToolResult => {
  expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
  return answer.result as unknown as ToolResult;
};

// The SDK's answer to a requestState that fails the codec: the tool never ran.
function expectStateRefused(answer: RpcAnswer) {
  expect(answer.result, JSON.stringify(answer.result)).toBeUndefined();
  expect(answer.error?.code).toBe(-32602);
  expect(answer.error?.message).toBe("Invalid or expired requestState");
}

// A requestState minted outside the server, with the same key and binding,
// for the expiry test. ctx is the little a bind callback reads.
async function mintFor(who: Identity, name: string, args: Record<string, unknown>, word: string, ttlSeconds: number) {
  const request = new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const ctx = { mcpReq: { method: "tools/call" }, http: { authInfo: { extra: { tenant: who, call: await toolCallOf(request) } } } } as unknown as ServerContext;
  return confirmationCodec(ttlSeconds).mint({ mode: "elicit", tool: name, word, nonce: crypto.randomUUID() }, ctx);
}

// ----------------------------------------------- which tools ask first

describe("which tools ask first", () => {
  const CONFIRMED = ["remove_member", "clear_draft", "add_policy_document", "bulk_import_orders", "approve_report", "invite_member"];

  it("every destructive tool, and the irreversible ones, take a confirmation; remove_member's old confirm flag is gone", async () => {
    const { tools } = await (await connectAs(newIdentity())).listTools();
    for (const name of CONFIRMED) {
      const tool = tools.find((t) => t.name === name)!;
      expect(Object.keys(tool.inputSchema.properties ?? {}), name).toContain("confirmation");
      expect(tool.inputSchema.required ?? [], name).not.toContain("confirmation");
      expect(Object.keys(tool.outputSchema?.properties ?? {}), name).toContain("confirmation");
    }
    // A new destructive tool can't forget it.
    for (const tool of tools.filter((t) => t.annotations?.destructiveHint)) expect(CONFIRMED, tool.name).toContain(tool.name);
    const remove = tools.find((t) => t.name === "remove_member")!;
    expect(Object.keys(remove.inputSchema.properties ?? {})).not.toContain("confirm");
  });
});

// ------------------------------------------------------- the form

describe("a client with forms: input_required with a sealed requestState", () => {
  it("asks with a form that says exactly what will happen and asks for the email, and changes nothing until the answer comes back", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await callAs(admin, "remove_member", { email }));

    const request = asked.inputRequests[CONFIRM_KEY]!;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.message).toContain(`Remove Sara Khan <${email}> (member) from your company`);
    expect(request.params.message).toContain(`type ${email}`);
    // One text field, for the word only: never a password, token or card.
    expect(Object.keys(request.params.requestedSchema.properties)).toEqual(["confirm_text"]);
    expect(request.params.requestedSchema.properties.confirm_text).toMatchObject({ type: "string" });
    expect(JSON.stringify(request.params.requestedSchema)).not.toMatch(/password|secret|token|card|cvv|iban/i);
    // The state is signed, not encrypted: it must hold nothing secret, and no
    // company or user ID (those are in the binding, which is only a hash).
    const body = JSON.parse(atob(asked.requestState.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/")));
    expect(body.p).toMatchObject({ mode: "elicit", tool: "remove_member", word: email });
    expect(asked.requestState).not.toContain(admin.orgId);
    expect(JSON.stringify(body)).not.toContain(admin.orgId);
    expect(JSON.stringify(body)).not.toContain(admin.userId);
    expect(await isMember(admin.orgId, memberId)).toBe(true);

    // The user types the email: removed.
    const done = toolResult(await callAs(admin, "remove_member", { email }, { ...typed(` ${email.toUpperCase()} `), requestState: asked.requestState }));
    expect(done.isError, textOf(done)).toBeFalsy();
    expect(done.structuredContent).toMatchObject({ email, removed: true });
    expect(await isMember(admin.orgId, memberId)).toBe(false);
  });

  it("a different word typed: refused, nothing changed", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    const done = toolResult(await callAs(admin, "remove_member", { email }, { ...typed("yes"), requestState: asked.requestState }));
    expect(done.isError).toBe(true);
    expect(textOf(done)).toContain("didn't match");
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("the user declines or cancels: a plain answer that nothing changed, not an error", async () => {
    const { admin, email, memberId } = await adminWithMember();
    for (const action of ["decline", "cancel"]) {
      const asked = askedOf(await callAs(admin, "remove_member", { email }));
      const done = toolResult(await callAs(admin, "remove_member", { email }, { inputResponses: { [CONFIRM_KEY]: { action } }, requestState: asked.requestState }));
      expect(done.isError, textOf(done)).toBeFalsy();
      expect(textOf(done)).toContain("Nothing was changed");
      expect(done.structuredContent).toMatchObject({ email, removed: false });
    }
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("refuses an answer that comes without its state (missing)", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const done = toolResult(await callAs(admin, "remove_member", { email }, typed(email)));
    expect(done.isError).toBe(true);
    expect(textOf(done)).toContain("without the sealed state");
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("refuses a state sent back without the answer", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    const done = toolResult(await callAs(admin, "remove_member", { email }, { requestState: asked.requestState }));
    expect(done.isError).toBe(true);
    expect(textOf(done)).toContain("without the user's answer");
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("refuses a state whose call was changed: other arguments, or another tool", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const other = newIdentity("member", admin.orgId);
    const otherEmail = `other-${other.userId}@example.com`;
    await addMember(other, "Ali Raza", otherEmail);

    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    // Confirmed for Sara, sent for Ali, even with Ali's email typed.
    expectStateRefused(await callAs(admin, "remove_member", { email: otherEmail }, { ...typed(otherEmail), requestState: asked.requestState }));
    // Or for another tool altogether.
    expectStateRefused(await callAs(admin, "clear_draft", {}, { ...typed("CLEAR"), requestState: asked.requestState }));
    expect(await isMember(admin.orgId, memberId)).toBe(true);
    expect(await isMember(admin.orgId, other.userId)).toBe(true);
  });

  it("refuses a state that was tampered with", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    const [v, body, mac] = asked.requestState.split(".");
    // A new payload under the old signature, and an old payload with a bad signature.
    const forged = JSON.parse(atob(body!.replaceAll("-", "+").replaceAll("_", "/")));
    forged.exp += 3600;
    const reBody = btoa(JSON.stringify(forged)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    for (const state of [`${v}.${reBody}.${mac}`, `${v}.${body}.${mac!.slice(0, -2)}AA`, "v1.garbage", "not-a-state"]) {
      expectStateRefused(await callAs(admin, "remove_member", { email }, { ...typed(email), requestState: state }));
    }
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("refuses an expired state (a fresh one made the same way still works, so only the expiry differs)", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const expired = await mintFor(admin, "remove_member", { email }, email, -1);
    expectStateRefused(await callAs(admin, "remove_member", { email }, { ...typed(email), requestState: expired }));
    expect(await isMember(admin.orgId, memberId)).toBe(true);

    const fresh = await mintFor(admin, "remove_member", { email }, email, 300);
    const done = toolResult(await callAs(admin, "remove_member", { email }, { ...typed(email), requestState: fresh }));
    expect(done.structuredContent, textOf(done)).toMatchObject({ removed: true });
  });

  it("refuses a state replayed by another admin of the same company", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const colleague = newIdentity("admin", admin.orgId);
    await addMember(colleague, "Second Admin", `${colleague.userId}@example.com`);
    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    expectStateRefused(await callAs(colleague, "remove_member", { email }, { ...typed(email), requestState: asked.requestState }));
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("refuses a confirmation replayed by a user from another company, through the real /mcp route", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const outsider = await signedUp("admin");
    const asked = askedOf(await rpcWithToken(await tokenOf(admin), "tools/call", { name: "remove_member", arguments: { email } }, { elicitation: "form" }));
    expectStateRefused(
      await rpcWithToken(await tokenOf(outsider), "tools/call", { name: "remove_member", arguments: { email }, ...typed(email), requestState: asked.requestState }, { elicitation: "form" }),
    );
    expect(await isMember(admin.orgId, memberId)).toBe(true);
    // The real owner of the state still can, through the same route.
    const done = toolResult(
      await rpcWithToken(await tokenOf(admin), "tools/call", { name: "remove_member", arguments: { email }, ...typed(email), requestState: asked.requestState }, { elicitation: "form" }),
    );
    expect(done.structuredContent, textOf(done)).toMatchObject({ removed: true });
  });

  it("a confirmation works once: the same state and answer again are refused", async () => {
    const admin = await signedUp("admin");
    const email = `new-admin-${crypto.randomUUID()}@example.com`;
    const asked = askedOf(await callAs(admin, "invite_member", { email, role: "admin" }));
    expect(asked.inputRequests[CONFIRM_KEY]!.params.message).toContain("as an ADMIN");
    const answer = { ...typed(email), requestState: asked.requestState };
    const first = toolResult(await callAs(admin, "invite_member", { email, role: "admin" }, answer));
    expect(first.structuredContent, textOf(first)).toMatchObject({ email, role: "admin", status: "invited" });
    const again = toolResult(await callAs(admin, "invite_member", { email, role: "admin" }, answer));
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("already used");
    expect(await pendingAdminInvites(admin.orgId, email)).toBe(1);
  });

  it("asks nothing for a member invitation: only making someone an admin is confirmed", async () => {
    const admin = await signedUp("admin");
    const done = toolResult(await callAs(admin, "invite_member", { email: `member-${crypto.randomUUID()}@example.com` }));
    expect(done.structuredContent, textOf(done)).toMatchObject({ role: "member", status: "invited" });
  });

  it("runs its own checks before asking: a member is refused without ever seeing a form", async () => {
    const member = await signedUp("member");
    const done = toolResult(await callAs(member, "remove_member", { email: "anyone@example.com" }));
    expect(textOf(done)).toContain("Not allowed (403)");
  });
});

// ----------------------------------------------- the two-call fallback

describe("a client without forms: two calls and a sealed confirmation token", () => {
  it("the first call only describes it and hands out a token; the second, with the token, acts", async () => {
    const { admin, email, memberId } = await adminWithMember();
    // callTool connects the 2025 way: no per-request capabilities, no forms.
    const first = await callTool(admin, "remove_member", { email });
    expect(first.isError, textOf(first)).toBeFalsy();
    expect(first.structuredContent).toMatchObject({ email, name: "Sara Khan", role: "member", removed: false });
    expect(textOf(first)).toContain("Nothing has been done yet");
    expect(textOf(first)).toContain(`Remove Sara Khan <${email}>`);
    const token = confirmationTokenOf(first)!;
    expect(token).toMatch(/^v1\./);
    expect(await isMember(admin.orgId, memberId)).toBe(true);

    const second = await callTool(admin, "remove_member", { email, confirmation: token });
    expect(second.structuredContent, textOf(second)).toMatchObject({ email, removed: true });
    expect(await isMember(admin.orgId, memberId)).toBe(false);
  });

  it("a 2026 client that shows only URL forms, or none, gets the fallback too", async () => {
    const { admin, email } = await adminWithMember();
    for (const elicitation of ["url", undefined] as const) {
      const first = toolResult(await rpcAs(admin, "tools/call", { name: "remove_member", arguments: { email } }, { elicitation }));
      expect(confirmationTokenOf(first), String(elicitation)).toMatch(/^v1\./);
    }
  });

  it("refuses a token for other arguments, a tampered or garbage token, and an expired one", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const other = newIdentity("member", admin.orgId);
    const otherEmail = `other-${other.userId}@example.com`;
    await addMember(other, "Ali Raza", otherEmail);
    const token = confirmationTokenOf(await callTool(admin, "remove_member", { email }))!;

    const changed = await callTool(admin, "remove_member", { email: otherEmail, confirmation: token });
    expect(textOf(changed)).toContain("made for a different call");
    const tampered = await callTool(admin, "remove_member", { email, confirmation: `${token.slice(0, -3)}AAA` });
    expect(textOf(tampered)).toContain("isn't valid");
    const garbage = await callTool(admin, "remove_member", { email, confirmation: "yes" });
    expect(textOf(garbage)).toContain("isn't valid");

    const request = new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remove_member", arguments: { email } } }) });
    const ctx = { mcpReq: { method: "tools/call" }, http: { authInfo: { extra: { tenant: admin, call: await toolCallOf(request) } } } } as unknown as ServerContext;
    const expired = await confirmationCodec(-1).mint({ mode: "token", tool: "remove_member", word: email, nonce: crypto.randomUUID() }, ctx);
    expect(textOf(await callTool(admin, "remove_member", { email, confirmation: expired }))).toContain("has expired");

    for (const result of [changed, tampered, garbage]) expect(result.isError).toBe(true);
    expect(await isMember(admin.orgId, memberId)).toBe(true);
    expect(await isMember(admin.orgId, other.userId)).toBe(true);
  });

  it("refuses a token replayed by another admin of the same company, or by a user from another company", async () => {
    // invite_member as admin: the same arguments make sense in any company,
    // so only the token's binding can stop the replay.
    const admin = await signedUp("admin");
    const colleague = newIdentity("admin", admin.orgId);
    await addMember(colleague, "Second Admin", `${colleague.userId}@example.com`);
    const outsider = await signedUp("admin");
    const args = { email: `new-admin-${crypto.randomUUID()}@example.com`, role: "admin" };
    const token = confirmationTokenOf(await callWithToken(await tokenOf(admin), "invite_member", args))!;
    expect(token).toMatch(/^v1\./);

    const byColleague = await callTool(colleague, "invite_member", { ...args, confirmation: token });
    expect(byColleague.isError).toBe(true);
    expect(textOf(byColleague)).toContain("made for a different call");
    const byOutsider = await callWithToken(await tokenOf(outsider), "invite_member", { ...args, confirmation: token });
    expect(byOutsider.isError).toBe(true);
    expect(textOf(byOutsider)).toContain("made for a different call");
    expect(await pendingAdminInvites(admin.orgId, args.email)).toBe(0);
    expect(await pendingAdminInvites(outsider.orgId, args.email)).toBe(0);

    // The token still works for the admin it was made for: the refusals didn't spend it.
    const own = await callWithToken(await tokenOf(admin), "invite_member", { ...args, confirmation: token });
    expect(own.structuredContent, textOf(own)).toMatchObject({ status: "invited" });
  });

  it("a token works once", async () => {
    const admin = await signedUp("admin");
    const email = `new-admin-${crypto.randomUUID()}@example.com`;
    const token = confirmationTokenOf(await callTool(admin, "invite_member", { email, role: "admin" }))!;
    expect(await pendingAdminInvites(admin.orgId, email)).toBe(0);
    expect((await callTool(admin, "invite_member", { email, role: "admin", confirmation: token })).structuredContent).toMatchObject({ status: "invited" });
    const again = await callTool(admin, "invite_member", { email, role: "admin", confirmation: token });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain("already used");
  });

  it("a form's requestState can't be used as a token, which would skip typing the word", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await callAs(admin, "remove_member", { email }));
    const done = toolResult(await callAs(admin, "remove_member", { email, confirmation: asked.requestState }));
    expect(done.isError).toBe(true);
    expect(textOf(done)).toContain("different action");
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });
});

// ------------------------------------------------------ the binding

describe("the binding", () => {
  it("is the label, the method, the company, the user, the tool and a digest of the arguments, and nothing else", async () => {
    const who = newIdentity("admin");
    const call = await toolCallOf(
      new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ method: "tools/call", params: { name: "remove_member", arguments: { email: "a@b.co", confirmation: "ignored" } } }) }),
    );
    const sameArgsOtherOrder = await toolCallOf(
      new Request("http://localhost/mcp", { method: "POST", body: JSON.stringify({ method: "tools/call", params: { arguments: { email: "a@b.co" }, name: "remove_member" } }) }),
    );
    expect(call).toEqual(sameArgsOtherOrder);
    const ctx = { mcpReq: { method: "tools/call" }, http: { authInfo: { extra: { tenant: who, call } } } } as unknown as ServerContext;
    expect(bindingOf(ctx).split("\0")).toEqual(["stockroom-confirm-v1", "tools/call", who.orgId, who.userId, "remove_member", call!.argsDigest]);
    // Nothing to bind to: no confirmation can be made or accepted.
    expect(() => bindingOf({ mcpReq: { method: "tools/call" } } as unknown as ServerContext)).toThrow();
  });
});

// --------------------------------------- authority at run time (step 16)

describe("between the form and the answer, the role is read again", () => {
  // Through the real /mcp route, which reads membership and role from the
  // database on every request: the answer is a new request.
  const viaRoute = async (who: Identity, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    rpcWithToken(await tokenOf(who), "tools/call", { name: "remove_member", arguments: args, ...extra }, { elicitation: "form" });

  it("an admin demoted before answering is refused, and nobody is removed", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await viaRoute(admin, { email }));
    await env.DB.prepare("UPDATE member SET role = 'member' WHERE organizationId = ? AND userId = ?").bind(admin.orgId, admin.userId).run();
    const done = toolResult(await viaRoute(admin, { email }, { ...typed(email), requestState: asked.requestState }));
    expect(done.isError).toBe(true);
    expect(textOf(done)).toContain("Not allowed (403)");
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });

  it("an admin removed before answering is refused at the door, and nobody is removed", async () => {
    const { admin, email, memberId } = await adminWithMember();
    const asked = askedOf(await viaRoute(admin, { email }));
    await env.DB.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(admin.orgId, admin.userId).run();
    const answer = await viaRoute(admin, { email }, { ...typed(email), requestState: asked.requestState });
    expect(answer.result).toBeUndefined();
    expect(await isMember(admin.orgId, memberId)).toBe(true);
  });
});
