import { afterEach, describe, expect, it, vi } from "vitest";
import { errorTypeOf } from "../../src/call-guard";
import { errorName, inSpan } from "../../src/observability";
import { logFailure, toolError } from "../../src/tool-result";
import { PLAN_LIMIT } from "../../src/company-usage";
import { RATE_LIMITED } from "../../src/user-state";

// Observability (step 17, OBSERVABILITY.md) without the database: the error
// type each failed tool call is logged with, the span helper, and the shape
// of a failure line. None of it may carry data from a request.

describe("errorTypeOf: the kind of failure a tool call is logged with", () => {
  it("is undefined for a call that worked", () => {
    expect(errorTypeOf({ content: [{ type: "text", text: "Saved." }] }, false)).toBeUndefined();
  });

  it("names each kind of refusal from its fixed first words", () => {
    expect(errorTypeOf(toolError(`${RATE_LIMITED}: too many calls.`), false)).toBe("rate_limited");
    expect(errorTypeOf(toolError(`${PLAN_LIMIT}: you have used 500 of 500 tool calls this month on Free.`), false)).toBe("plan_limit");
    expect(errorTypeOf(toolError('Not allowed (403): only company admins can invite members, and your role is "member".'), false)).toBe("not_allowed");
    expect(errorTypeOf(toolError("Stockroom couldn't answer just now. Try again in a moment."), false)).toBe("unavailable");
    expect(errorTypeOf(toolError("No customer with customer_id 999."), false)).toBe("refused");
  });

  it("says exception when the tool threw, whatever the result", () => {
    expect(errorTypeOf({ isError: true }, true)).toBe("exception");
    expect(errorTypeOf(undefined, true)).toBe("exception");
  });
});

describe("inSpan: a named span around one piece of work", () => {
  it("returns what the work returns", async () => {
    expect(await inSpan("test.ok", { org: "org-a", write: false }, async () => 42)).toBe(42);
  });

  it("throws the work's own error on, unchanged", async () => {
    const error = new TypeError("boom");
    await expect(inSpan("test.fail", {}, async () => Promise.reject(error))).rejects.toBe(error);
  });

  it("records an error by its class and SQLSTATE only, never its message", () => {
    const duplicate = Object.assign(new Error('Key (email)=(ali@quettagrocers.example) already exists.'), { code: "23505" });
    expect(errorName(duplicate)).toBe("Error 23505");
    expect(errorName(new TypeError("Quetta Grocers"))).toBe("TypeError");
    expect(errorName("a string")).toBe("string");
  });
});

describe("logFailure: one JSON line per failure", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is a single JSON object with event, where and the error's kind", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
    logFailure("create_order", Object.assign(new Error("secret detail"), { code: "40001", table: "orders" }));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "failure", where: "create_order", code: "40001", table: "orders" });
    expect(lines[0]).not.toContain("secret detail");
  });
});
