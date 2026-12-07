// A recoverable error: the text tells the model what to do next.
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// What a failed database call may put in the Worker's logs: what kind of
// error it was and which schema object, never the data (lesson 19.10).
// Postgres error messages can quote values ('invalid input syntax for type
// date: "..."'), and their detail quotes whole rows ('Key (org_id, email)=
// (..., ...) already exists'), so neither is logged. Logs are read by more
// people, kept longer and copied to more places than the database.
export function logFailure(where: string, error: unknown): void {
  const e = (typeof error === "object" && error !== null ? error : {}) as Record<string, unknown>;
  const safe: Record<string, string> = {};
  // SQLSTATE (for example 23505 unique_violation), and the names of the
  // table, column and constraint involved: schema, not data.
  for (const key of ["code", "table", "column", "constraint", "routine"]) {
    if (typeof e[key] === "string") safe[key] = e[key];
  }
  // An error our own code threw (no SQLSTATE): its class name only.
  if (!safe.code) safe.error = error instanceof Error ? error.name : typeof error;
  console.error(`${where} failed`, JSON.stringify(safe));
}
