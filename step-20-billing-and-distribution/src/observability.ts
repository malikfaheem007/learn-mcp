import * as workers from "cloudflare:workers";

// Custom spans (step 17). Workers traces already show every request, every
// fetch to Neon's Hyperdrive and every binding call, but not which part of
// OUR code they belong to. inSpan wraps one piece of work (a tool call, a
// database transaction, a queue send, a Workflow call) in a named span, so a
// slow or failing request in the trace view says "db.transaction, write,
// 1.2 s" instead of an unnamed gap. See OBSERVABILITY.md.
//
// What a span may carry: names, opaque IDs (company, user, request), counts,
// durations and outcomes. Never a query, an argument, a value, a token, an
// email address or a name: traces are read by more people and kept longer
// than the data, exactly like logs (lesson 19.10).

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

// The runtime's tracing API, if this runtime has it. It is read through the
// module namespace (not a named import), so an older runtime or the local
// test runner without it runs the work with no span instead of failing.
const tracing = (workers as { tracing?: Tracing }).tracing;

// Runs `work` inside a span called `name`. The span ends when the work
// settles, with status ok or error; a thrown error is recorded by its class
// name only (its message can quote data) and thrown on unchanged.
export async function inSpan<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  if (typeof tracing?.startSpan !== "function") return work();
  const span = tracing.startSpan(name);
  span.setAttributes(attributes);
  try {
    // withActiveSpan makes this span the parent of any span started inside
    // the work (a tool call's database transaction nests under the tool).
    const result = await tracing.withActiveSpan(span, work);
    span.setStatus({ code: "ok" });
    return result;
  } catch (error) {
    span.setStatus({ code: "error" });
    span.recordException({ name: errorName(error) });
    throw error;
  } finally {
    span.end();
  }
}

// A thrown value's class name (Error, TypeError, ProtocolError...), never its
// message. A Postgres error's SQLSTATE code is kept too: it names the kind of
// failure (23505 unique_violation), not the data.
export function errorName(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${error.name} ${code}` : error.name;
  }
  return typeof error;
}
