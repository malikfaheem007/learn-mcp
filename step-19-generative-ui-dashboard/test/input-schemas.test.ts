import { describe, expect, it } from "vitest";
import { MAX_IMPORT_BYTES } from "../src/order-imports";
import { MAX_DOCUMENT_CHARS } from "../src/policies";
import { callTool, connectAs, newIdentity, textOf } from "./helpers";

// Step 16: every tool's input is bounded, read from what tools/list tells
// clients (the JSON Schema Zod gives the SDK), so a new tool can't forget.
// - a string has a maximum length, is one of a list (enum, const), or has a
//   fixed shape (a date, a UUID, or a pattern anchored at both ends with no
//   open-ended repeat, such as ^[A-Z]{3}$);
// - a number has a minimum and a maximum;
// - a list has a maximum number of items;
// - an object accepts no field it doesn't define.
// Server-side checks (a real date, a customer of this company) come on top.

type Schema = {
  type?: string | string[];
  properties?: Record<string, Schema>;
  items?: Schema;
  anyOf?: Schema[];
  oneOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  maxLength?: number;
  format?: string;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  maxItems?: number;
  additionalProperties?: unknown;
};

// Formats whose values have a fixed length.
const FIXED_FORMATS = new Set(["date", "uuid", "date-time", "time"]);
// A pattern that pins the whole value and repeats nothing without a limit.
const fixedPattern = (pattern?: string) => !!pattern && pattern.startsWith("^") && pattern.endsWith("$") && !/[+*]|\{\d+,\}/.test(pattern);
const boundedString = (s: Schema) => s.maxLength !== undefined || FIXED_FORMATS.has(s.format ?? "") || fixedPattern(s.pattern);

function problemsOf(schema: Schema, path: string): string[] {
  const out: string[] = [];
  for (const alt of [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) out.push(...problemsOf(alt, path));
  if (schema.enum || schema.const !== undefined) return out;
  const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
  if (types.includes("string") && !boundedString(schema)) out.push(`${path}: a string with no maxLength`);
  if (types.includes("number") || types.includes("integer")) {
    if (schema.minimum === undefined && schema.exclusiveMinimum === undefined) out.push(`${path}: a number with no minimum`);
    if (schema.maximum === undefined && schema.exclusiveMaximum === undefined) out.push(`${path}: a number with no maximum`);
  }
  if (types.includes("array")) {
    if (schema.maxItems === undefined) out.push(`${path}: a list with no maxItems`);
    if (schema.items) out.push(...problemsOf(schema.items, `${path}[]`));
  }
  if (types.includes("object") || schema.properties) {
    if (schema.additionalProperties !== false) out.push(`${path}: an object that accepts fields it doesn't define`);
    for (const [key, value] of Object.entries(schema.properties ?? {})) out.push(...problemsOf(value, `${path}.${key}`));
  }
  return out;
}

describe("every tool's input schema", () => {
  it("bounds every string, number and list, and accepts no extra field", async () => {
    const { tools } = await (await connectAs(newIdentity())).listTools();
    const problems = tools.flatMap((tool) => problemsOf(tool.inputSchema as Schema, tool.name));
    expect(problems).toEqual([]);
  });

  // The two big text inputs used to allow far more than the server ever
  // takes. Now the schema's limit is the real one.
  it("caps the CSV file and a policy document at their real limits", async () => {
    const { tools } = await (await connectAs(newIdentity())).listTools();
    const field = (tool: string, name: string) => (tools.find((t) => t.name === tool)?.inputSchema as Schema).properties?.[name];
    expect(field("bulk_import_orders", "csv")?.maxLength).toBe(MAX_IMPORT_BYTES);
    expect(field("add_policy_document", "text")?.maxLength).toBe(MAX_DOCUMENT_CHARS);
  });

  it("refuses one character over the limit with a message that says how to fix it", async () => {
    const admin = newIdentity("admin");
    const csv = await callTool(admin, "bulk_import_orders", { csv: "x".repeat(MAX_IMPORT_BYTES + 1) });
    expect(csv.isError).toBe(true);
    expect(textOf(csv)).toContain("Split it into smaller files");
    const doc = await callTool(admin, "add_policy_document", { document_id: "big", text: "x".repeat(MAX_DOCUMENT_CHARS + 1) });
    expect(doc.isError).toBe(true);
    expect(textOf(doc)).toContain(`the limit is ${MAX_DOCUMENT_CHARS}`);
  });
});
