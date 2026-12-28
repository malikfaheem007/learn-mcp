import {
  acceptedContent,
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type AuthInfo,
  type CallToolResult,
  type InputRequiredResult,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { logFailure, toolError } from "./tool-result";
import { userStateOf } from "./user-state";

// Confirmations for destructive and irreversible tools (step 16, SECURITY.md
// risk 2). Before such a tool acts, the user must say yes, and the server, not
// the model, checks that they did:
//
// - A client that supports elicitation gets a form (multi round-trip request,
//   MCP 2026-07-28): the tool returns input_required with the form and a
//   sealed requestState. The user types the word the form names (an email, a
//   number, CLEAR), the client calls the tool again with the answer and the
//   state, and only then does the tool act.
// - A client without elicitation gets two calls: the first only describes what
//   would happen and returns a sealed confirmation token; the second must send
//   the token back in its `confirmation` argument.
//
// The state and the token are sealed with an HMAC key kept as a Worker secret
// (CONFIRMATION_HMAC_KEY), by the MCP SDK's createRequestStateCodec. It signs
// what we give it, checks the expiry and compares in constant time. It binds
// the state to whatever bindingOf (below) returns, and to nothing else, so
// bindingOf is the line that decides who and what a confirmation is good for.

// How long a confirmation stays good: long enough to read a form, short
// enough that an old one lying in a chat log is useless.
export const CONFIRMATION_TTL_SECONDS = 300;

// The key in inputRequests / inputResponses for our one question.
export const CONFIRM_KEY = "confirm";

// The argument the two-call fallback sends the token back in. Every confirmed
// tool adds it to its input schema.
export const confirmationArg = z
  .string()
  .max(2000)
  .optional()
  .describe(
    "Leave this out on the first call. If the first call returned a confirmation token, show the user what it says will happen, and only if they agree call again with exactly the same arguments plus this token.",
  );

// What the tool says in its result when nothing has happened yet (the
// fallback's first call): the token and when it runs out. Every confirmed
// tool's output schema has it as an optional field.
export const ConfirmationNeeded = z
  .object({
    token: z.string().describe("Send this back as `confirmation`, with the same arguments, once the user has agreed."),
    expires_at: z.string().describe("After this the token is refused and the first call must be made again."),
  })
  .optional()
  .describe("Present only when nothing has been done yet because the user must confirm first.");

// ------------------------------------------------------ what is sealed

// What the server writes into the sealed state. The codec SIGNS it but does
// not encrypt it: anyone holding the state can read it, so it holds nothing
// secret. The word is shown to the user in the form anyway.
// - mode: "elicit" for a form's requestState, "token" for the fallback's
//   token, so one can never be used as the other (a form's state sent back as
//   a token would skip typing the word). "url" (step 20) for a page the user
//   was asked to open (askToOpenUrl, below): it confirms nothing, and every
//   check above refuses it.
// - nonce: a random ID, used once (see redeem, below).
type Sealed = { mode: "elicit" | "token" | "url"; tool: string; word: string; nonce: string };

// The call being made, read from the JSON-RPC body before the MCP handler
// runs (see toolCallOf) and carried in authInfo.extra, where bindingOf can
// see it: the codec's bind callback gets the request context, which holds
// no tool arguments of its own.
export type ToolCall = { name: string; argsDigest: string };

// THE BINDING. Exactly these six values, joined with NUL bytes, are what a
// confirmation is bound to:
//   1. "stockroom-confirm-v1", a label, so this HMAC can't be mistaken for any other use of the key
//   2. the MCP method, "tools/call"
//   3. the company (orgId) from the verified token
//   4. the user (userId) from the verified token
//   5. the tool's name
//   6. a SHA-256 of the tool's arguments, in a fixed key order, leaving out
//      only `confirmation` itself (the fallback's second call adds it)
// Plus, from the codec itself: the expiry (CONFIRMATION_TTL_SECONDS) and the
// signature over the payload. So another user, another company, another
// tool or one changed argument gives a different binding, and the state is
// refused. Nothing missing is ever filled in: without a tenant or a call
// this throws, and the codec refuses (fail closed).
export function bindingOf(ctx: ServerContext): string {
  const extra = ctx.http?.authInfo?.extra;
  const tenant = extra?.tenant as TenantContext | undefined;
  const call = extra?.call as ToolCall | undefined;
  if (!tenant || !call) throw new Error("nothing to bind a confirmation to");
  return ["stockroom-confirm-v1", ctx.mcpReq.method, tenant.orgId, tenant.userId, call.name, call.argsDigest].join("\0");
}

// The codec, made from the Worker secret. ttlSeconds is a parameter only so
// a test can make a state that has already expired.
export function confirmationCodec(ttlSeconds = CONFIRMATION_TTL_SECONDS): RequestStateCodec<Sealed> {
  const key = env.CONFIRMATION_HMAC_KEY;
  if (!key) throw new Error("CONFIRMATION_HMAC_KEY is not set");
  return createRequestStateCodec<Sealed>({ key, ttlSeconds, bind: bindingOf });
}

// For new McpServer(..., { requestState: { verify } }): the SDK runs it on
// every request that carries a requestState, before the tool. Any failure
// (bad signature, expired, other binding, garbage) is answered with the
// JSON-RPC error -32602 "Invalid or expired requestState", and the tool
// never runs.
export function verifyRequestState(state: string, ctx: ServerContext): Promise<Sealed> {
  return confirmationCodec().verify(state, ctx);
}

// ------------------------------------------------- the call, for binding

// Object keys sorted at every level, so the same arguments always give the
// same text, whatever order the client sent them in.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

async function sha256(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Reads which tool a request calls and digests its arguments, from a copy of
// the body so the MCP handler still gets the original. Anything that isn't a
// single tools/call gives undefined, and then no confirmation can be minted
// or accepted for it.
export async function toolCallOf(request: Request): Promise<ToolCall | undefined> {
  if (request.method !== "POST") return undefined;
  try {
    const body = (await request.clone().json()) as { method?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (body.method !== "tools/call" || typeof body.params?.name !== "string") return undefined;
    const args = body.params.arguments;
    const rest = args !== null && typeof args === "object" && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
    delete rest.confirmation;
    return { name: body.params.name, argsDigest: await sha256(canonical(rest)) };
  } catch {
    return undefined;
  }
}

// The authInfo the MCP handler gets: the same, plus the call to bind to.
export async function withToolCall(request: Request, authInfo: AuthInfo): Promise<AuthInfo> {
  const call = await toolCallOf(request);
  return call ? { ...authInfo, extra: { ...authInfo.extra, call } } : authInfo;
}

// ------------------------------------------------------- asking

// Whether this request's client can show a form. On 2026-07-28 every request
// carries the client's capabilities; a bare `elicitation: {}` means forms
// (the spec's reading for older clients). An older (2025) request carries
// none, so it gets the two-call fallback.
const Capabilities = z.object({ elicitation: z.object({ form: z.unknown().optional(), url: z.unknown().optional() }).optional() });
export function clientCanElicit(extra: ServerContext): boolean {
  const envelope: Record<string, unknown> = extra.mcpReq.envelope ?? {};
  const parsed = Capabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  const elicitation = parsed.success ? parsed.data.elicitation : undefined;
  if (!elicitation) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

// The form: one text field. Never a password, token or card number here (the
// elicitation spec forbids asking for those in form mode): only the word.
const answerSchema = (word: string) =>
  z.object({
    confirm_text: z
      .string()
      .max(320)
      .describe(`Type ${word} to confirm. Anything else cancels.`)
      .meta({ title: `Type ${word} to confirm` }),
  });

// Emails and words are compared without case or surrounding spaces; numbers
// must match exactly.
const same = (typed: string, word: string) => typed.trim().toLowerCase() === word.trim().toLowerCase();

// What a confirmed tool tells confirmFirst.
export type Confirmation = {
  tool: string;
  // Exactly what will happen, in plain words, shown in the form and the
  // fallback's first answer. "Remove Sara Khan <sara@x.com> (member) from your company."
  what: string;
  // What the user must type: the member's email, the number of orders, CLEAR, PUBLISH.
  word: string;
  // The tool's structured result for "nothing has happened": it must fit the
  // tool's output schema, which has an optional `confirmation` field.
  preview: Record<string, unknown>;
};

export type Gate = { go: true } | { go: false; result: CallToolResult | InputRequiredResult };

// Each refusal says nothing changed and what to do; none of them acts.
const REFUSED = {
  noState: "Refused: this confirmation answer came without the sealed state the server sent with the form, so nothing was changed. Call the tool again, without any answer, to be asked again.",
  noAnswer: "Refused: the call came back without the user's answer to the form, so nothing was changed. Call the tool again, without any answer, to be asked again.",
  badAnswer: "Refused: the answer to the form wasn't in the expected shape, so nothing was changed. Call the tool again to be asked again.",
  mismatch: (word: string) => `Not confirmed: the text typed didn't match ${word}, so nothing was changed. If the user does want this, call the tool again and they will be asked again.`,
  used: "Refused: this confirmation was already used once, so nothing was changed. Call the tool again, without a confirmation, to get a new one.",
  otherTool: "Refused: this confirmation was made for a different action, so nothing was changed. Call the tool again, without a confirmation, to get a new one.",
  broken: "Stockroom couldn't check the confirmation just now, so nothing was changed. Try again in a moment.",
} as const;

// Why a fallback token was refused, in words. The codec's reasons are fixed
// codes, never data.
function tokenRefusal(reason: string): string {
  if (reason === "expired")
    return `Refused: this confirmation token has expired (they last ${CONFIRMATION_TTL_SECONDS / 60} minutes), so nothing was changed. Call the tool again without a confirmation to get a new one, and check with the user again.`;
  if (reason === "bind")
    return "Refused: this confirmation token was made for a different call (other arguments, another user or another company), so nothing was changed. Call the tool again without a confirmation to get one for this call.";
  return "Refused: this confirmation token isn't valid, so nothing was changed. Call the tool again without a confirmation to get a new one.";
}

// Marks a confirmation as used, in the user's own Durable Object, so the same
// state or token can't do the action twice (the spec asks servers to enforce
// one-time use themselves). If the object can't be reached, the action
// doesn't run unchecked.
async function redeem(tenant: TenantContext, nonce: string): Promise<Gate | null> {
  try {
    const fresh = await userStateOf(tenant).redeemConfirmation(nonce, Date.now() + CONFIRMATION_TTL_SECONDS * 1000);
    return fresh ? null : { go: false, result: toolError(REFUSED.used) };
  } catch (error) {
    logFailure("confirmation redeem", error);
    return { go: false, result: toolError(REFUSED.broken) };
  }
}

// The heart of it. A tool calls this once its own checks have passed (role,
// input, the target exists), right before it acts, and acts only on
// { go: true }. Otherwise it returns `result` as its answer.
export async function confirmFirst(
  extra: ServerContext,
  tenant: TenantContext,
  confirmation: string | undefined,
  spec: Confirmation,
): Promise<Gate> {
  let codec: RequestStateCodec<Sealed>;
  try {
    codec = confirmationCodec();
  } catch (error) {
    logFailure(`${spec.tool} confirmation`, error);
    return { go: false, result: toolError(REFUSED.broken) };
  }
  const refuse = (text: string): Gate => ({ go: false, result: toolError(text) });

  // The fallback's second call: the token must check out.
  if (confirmation !== undefined) {
    let sealed: Sealed;
    try {
      sealed = await codec.verify(confirmation, extra);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "malformed";
      console.log(JSON.stringify({ event: "confirmation.refused", tool: spec.tool, org: tenant.orgId, reason }));
      return refuse(tokenRefusal(reason));
    }
    if (sealed.mode !== "token" || sealed.tool !== spec.tool || sealed.word !== spec.word) return refuse(REFUSED.otherTool);
    return (await redeem(tenant, sealed.nonce)) ?? { go: true };
  }

  // The SDK has already checked any requestState against the codec (or
  // refused the call with -32602) before this tool ran.
  const state = extra.mcpReq.requestState<Sealed>();
  const answer = inputResponse(extra.mcpReq.inputResponses, CONFIRM_KEY);

  if (state === undefined) {
    // An answer with no state: we can't know what it answers.
    if (answer.kind !== "missing") return refuse(REFUSED.noState);
    const fresh = { tool: spec.tool, word: spec.word, nonce: crypto.randomUUID() };

    if (clientCanElicit(extra)) {
      const requestState = await codec.mint({ mode: "elicit", ...fresh }, extra);
      return {
        go: false,
        result: inputRequired({
          inputRequests: {
            [CONFIRM_KEY]: inputRequired.elicit({
              message: `${spec.what} This can't be undone. To confirm, type ${spec.word} below.`,
              requestedSchema: answerSchema(spec.word),
            }),
          },
          requestState,
        }),
      };
    }

    // No forms: describe it, and hand out a token for the second call.
    const token = await codec.mint({ mode: "token", ...fresh }, extra);
    const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_SECONDS * 1000).toISOString();
    return {
      go: false,
      result: {
        content: [
          {
            type: "text",
            text:
              `Nothing has been done yet. This would: ${spec.what} It can't be undone. ` +
              `Tell the user exactly that and ask them to confirm. Only if they clearly say yes, call ${spec.tool} again with the same arguments and confirmation: "${token}". ` +
              `The token works once, for this user and these arguments only, until ${expiresAt}.`,
          },
        ],
        structuredContent: { ...spec.preview, confirmation: { token, expires_at: expiresAt } },
      },
    };
  }

  // A retry carrying a verified state: it must be a form's state for this tool.
  if (state.mode !== "elicit" || state.tool !== spec.tool || state.word !== spec.word) return refuse(REFUSED.otherTool);
  if (answer.kind === "missing") return refuse(REFUSED.noAnswer);
  if (answer.kind !== "elicit") return refuse(REFUSED.badAnswer);
  if (answer.action !== "accept") {
    // The user said no, or closed the form: a normal answer, not an error.
    return {
      go: false,
      result: {
        content: [{ type: "text", text: `Nothing was changed: the user ${answer.action === "decline" ? "declined" : "cancelled"} the confirmation. Don't try again unless they ask.` }],
        structuredContent: spec.preview,
      },
    };
  }
  const typed = acceptedContent(extra.mcpReq.inputResponses, CONFIRM_KEY, answerSchema(spec.word));
  if (!typed) return refuse(REFUSED.badAnswer);
  if (!same(typed.confirm_text, spec.word)) return refuse(REFUSED.mismatch(spec.word));
  return (await redeem(tenant, state.nonce)) ?? { go: true };
}

// --------------------------------------------- opening a page (step 20)

// URL-mode elicitation: the client offers to open a page in the user's own
// browser, outside the chat, such as Stripe's Checkout page. Nothing typed on
// that page passes through the client or the model, which is why a payment
// uses this and never a form (the elicitation spec forbids asking for card
// details in form mode).

// Whether this request's client can open a page for the user.
export function clientCanOpenUrls(extra: ServerContext): boolean {
  const envelope: Record<string, unknown> = extra.mcpReq.envelope ?? {};
  const parsed = Capabilities.safeParse(envelope[CLIENT_CAPABILITIES_META_KEY]);
  return parsed.success && parsed.data.elicitation?.url !== undefined;
}

export const OPEN_KEY = "open_page";

// The answer to a page the client was asked to open, when this call is that
// retry: the state is the server's own, sealed for this user, tool and
// arguments, so the tool knows it already made the page and must not make
// another. null when this call is not such a retry.
export function openedUrlAnswer(extra: ServerContext, tool: string): "accept" | "decline" | "cancel" | "missing" | null {
  const state = extra.mcpReq.requestState<Sealed>();
  if (state === undefined || state.mode !== "url" || state.tool !== tool) return null;
  const answer = inputResponse(extra.mcpReq.inputResponses, OPEN_KEY);
  return answer.kind === "elicit" ? answer.action : "missing";
}

// Asks the client to open `url` for the user, with a sealed requestState so
// the retry can be recognised (openedUrlAnswer). Only call it when
// clientCanOpenUrls is true; otherwise give the link as plain text.
export async function askToOpenUrl(extra: ServerContext, spec: { tool: string; message: string; url: string }): Promise<InputRequiredResult> {
  const requestState = await confirmationCodec().mint({ mode: "url", tool: spec.tool, word: "", nonce: crypto.randomUUID() }, extra);
  return inputRequired({
    inputRequests: { [OPEN_KEY]: inputRequired.elicitUrl({ message: spec.message, url: spec.url }) },
    requestState,
  });
}
