import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { COMPARISON_NAMES, COMPARISONS, runComparison } from "./compare-designs";
import { forTenant, type TenantContext } from "./db";
import { BadCursorError, listOrders } from "./orders";
import { QUESTION_NAMES, QUESTIONS, runQuestion, type Row } from "./questions";
import { GROUP_BYS, salesSummary } from "./sales-summary";
import { describeSchema } from "./schema-info";
import { toolError } from "./tool-result";

// Stockroom's read-only sales tools: describe_schema, answer_business_question
// and compare_designs (step 5), and list_orders and get_sales_summary
// (step 6). Each one:
// - runs only SQL written in this project (src/questions.ts,
//   src/compare-designs.ts, src/schema-info.ts); the model picks a name from
//   a list and never sends SQL;
// - works only on `ctx.orgId`, the signed-in user's company from the
//   verified token, inside forTenant (src/db.ts), which sets that company for
//   one transaction. No tool takes a company or user ID as input;
// - changes nothing, so it is marked readOnlyHint.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// The most rows a list question returns, so a result stays small enough for
// the model's context.
const MAX_ROWS = 25;

// The most orders one list_orders page returns. Orders are longer than a
// summary row, so a smaller page keeps the result well inside the context.
const MAX_PAGE_SIZE = 50;

// Shown when the database can't be reached or a query fails. The details go
// to the Worker's logs, not to the model.
const DATABASE_ERROR =
  "The sales database couldn't answer just now. Try the same call again in a moment; if it keeps failing, tell the user the sales data is unavailable right now.";

// ---------------------------------------------------------------- schemas

const Cell = z.union([z.string(), z.number(), z.null()]);

const Column = z.object({
  name: z.string(),
  type: z.string(),
  required: z.boolean().describe("True if the column is NOT NULL."),
  about: z.string().nullable(),
});

const Table = z.object({
  name: z.string(),
  about: z.string().nullable(),
  rows_in_your_company: z.number(),
  columns: z.array(Column),
  primary_key: z.string().nullable(),
  foreign_keys: z.array(z.string()).describe("Links to other tables. Each includes org_id, so a row can only point at its own company's rows."),
  unique: z.array(z.string()),
  checks: z.array(z.string()),
});

const questionList = QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].about}`).join("\n");
const comparisonList = COMPARISON_NAMES.map((name) => `- ${name}: ${COMPARISONS[name].about}`).join("\n");

const LabelledValue = z.object({ label: z.string(), value: z.string().nullable() });
const Difference = z.object({
  label: z.string(),
  flat: z.string().nullable().describe("The flat sheet's answer, or null if the sheet has no such row."),
  normalized: z.string().nullable().describe("The normalized tables' answer, or null if they have no such row."),
});

// ---------------------------------------------------------------- tools

export function registerSalesTools(server: McpServer, ctx: TenantContext): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes how your company's sales data is organised: each table's purpose, its columns (type, required), its primary key, its foreign keys (the links between tables), its unique and check rules, and how many rows your company has in it. Use it when the user asks how the data is structured, what a table or column means, or how the tables link. It returns structure only: no sales figures and no sample rows. For numbers use answer_business_question. For why the old spreadsheet was a problem (a customer with two cities or two emails, a product in two categories), use compare_designs, which shows the actual rows that disagree. Set include_flat_sheet to also list the spreadsheet's columns.",
      inputSchema: z.object({
        include_flat_sheet: z
          .boolean()
          .default(false)
          .describe("Also describe staging.flat_sales, the spreadsheet the data arrived in, to compare with the normalized tables."),
      }),
      outputSchema: z.object({ tables: z.array(Table) }),
      annotations: READ_ONLY,
    },
    async ({ include_flat_sheet }) => {
      try {
        const tables = await forTenant(ctx, (db) => describeSchema(db, ctx.orgId, include_flat_sheet));
        const text = tables
          .map((t) =>
            [
              `${t.name} (${t.rows_in_your_company} rows in your company): ${t.about ?? ""}`,
              `  columns: ${t.columns.map((c) => `${c.name} ${c.type}${c.required ? "" : " (optional)"}`).join(", ")}`,
              ...[t.primary_key, ...t.foreign_keys, ...t.unique, ...t.checks].filter(Boolean).map((d) => `  ${d}`),
            ].join("\n"),
          )
          .join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (error) {
        console.error("describe_schema failed:", error instanceof Error ? error.message : error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed sales questions from your company's own data, for all time or for a date range. Use it for questions about revenue, products, customers, cities, categories, orders and prices, such as \"who bought the most last month?\" (best_customers, with from and to set to the first and last day of last month). Pick the closest question; it can't run any other query and never takes SQL. Call order_summary first if you need the dates the data covers. Amounts are in the currency the sales were recorded in (rupees for the sample data).",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe(`Which question to answer:\n${questionList}`),
        from: z.iso.date().optional().describe("First day to include, as YYYY-MM-DD. Leave out to start from the first sale."),
        to: z.iso.date().optional().describe("Last day to include, as YYYY-MM-DD. Leave out to include every sale up to now."),
        limit: z
          .int()
          .min(1)
          .max(MAX_ROWS)
          .default(10)
          .describe(`Most rows to return for questions that list things (top_products, best_customers, largest_orders, slow_products, lapsed_customers). 1 to ${MAX_ROWS}.`),
      }),
      outputSchema: z.object({
        question: z.enum(QUESTION_NAMES),
        about: z.string(),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), Cell)),
      }),
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The period is backwards: from (${from}) is after to (${to}). Swap them and call again.`);
      }
      const period = { from: from ?? null, to: to ?? null };
      try {
        const { columns, rows } = await forTenant(ctx, (db) => runQuestion(db, ctx.orgId, question, period, limit));
        const when = `${period.from ?? "the first sale"} to ${period.to ?? "now"}`;
        const text =
          rows.length === 0
            ? `${question}: no rows. Your company has no sales from ${when}.`
            : `${question} (${when}): ${QUESTIONS[question].about}\n\n${markdownTable(columns, rows)}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: { question, about: QUESTIONS[question].about, period, columns, rows },
        };
      } catch (error) {
        console.error("answer_business_question failed:", error instanceof Error ? error.message : error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized design",
      description:
        "Asks one question twice for your company: of staging.flat_sales, the spreadsheet the sales arrived in, and of the normalized tables (customers, categories, products, orders, order_items). It lists every row where the two answers differ and explains which anomaly or broken normal form causes it. Use it whenever the user asks why the old spreadsheet was a problem, why normalization matters, or why the old sheet gave a customer two cities, two emails, or a product two categories: it answers from the company's real rows, not from general knowledge. For ordinary sales questions use answer_business_question instead.",
      inputSchema: z.object({
        question: z.enum(COMPARISON_NAMES).describe(`Which question to ask of both designs:\n${comparisonList}`),
      }),
      outputSchema: z.object({
        question: z.enum(COMPARISON_NAMES),
        about: z.string(),
        label: z.string().describe("What each row's label is."),
        value: z.string().describe("What each row's value is."),
        differences: z.array(Difference),
        explanation: z.string(),
        flat: z.array(LabelledValue).describe(`The flat sheet's full answer (at most ${MAX_ROWS} rows).`),
        normalized: z.array(LabelledValue).describe(`The normalized tables' full answer (at most ${MAX_ROWS} rows).`),
        truncated: z.boolean().describe("True if a list was cut to keep the result small."),
      }),
      annotations: READ_ONLY,
    },
    async ({ question }) => {
      const comparison = COMPARISONS[question];
      try {
        const result = await forTenant(ctx, (db) => runComparison(db, ctx.orgId, question));
        const truncated = [result.flat, result.normalized, result.differences].some((list) => list.length > MAX_ROWS);
        const show = (v: string | null) => (v === null ? "(no such row)" : v);
        let text: string;
        if (result.flat.length === 0 && result.normalized.length === 0) {
          text = `${question}: your company has no sales in either design yet, so there is nothing to compare.`;
        } else if (result.flat.length === 0) {
          // Companies that started in the normalized tables never had a
          // spreadsheet, so every row would look like a "difference".
          text = `${question}: your company has no rows in staging.flat_sales (the spreadsheet), so there is nothing to compare its ${result.normalized.length} normalized row(s) with. Use answer_business_question for the figures.`;
        } else if (result.differences.length === 0) {
          text = `${question}: both designs give the same answer for your company (${result.normalized.length} rows), so this question shows no anomaly in your data.`;
        } else {
          const lines = result.differences
            .slice(0, MAX_ROWS)
            .map((d) => `- ${d.label}: flat sheet says ${show(d.flat)}; normalized says ${show(d.normalized)}`);
          text = `${question} (${comparison.label} -> ${comparison.value}): ${result.differences.length} difference(s).\n${lines.join("\n")}\n\nWhy: ${comparison.explanation}`;
        }
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            question,
            about: comparison.about,
            label: comparison.label,
            value: comparison.value,
            differences: result.differences.slice(0, MAX_ROWS),
            explanation: comparison.explanation,
            flat: result.flat.slice(0, MAX_ROWS),
            normalized: result.normalized.slice(0, MAX_ROWS),
            truncated,
          },
        };
      } catch (error) {
        console.error("compare_designs failed:", error instanceof Error ? error.message : error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // ------------------------------------------------- lists and summaries

  const OrderRow = z.object({
    order_no: z.string(),
    order_date: z.string(),
    customer_id: z.number(),
    customer: z.string(),
    city: z.string(),
    lines: z.number(),
    units: z.number(),
    order_total: z.string(),
  });

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description: `Lists your company's orders, newest first, one page at a time: order number, date, customer, number of lines, units and order total. Use it to browse or look up orders ("show me last week's orders", "what did Quetta Grocers order?", "which orders included cooking oil?"). Filter by a date range, a customer_id or a product_id (get them from get_sales_summary). Each page has at most ${MAX_PAGE_SIZE} orders; if next_cursor is not null there are more, so call again with the same filters and that cursor. Don't page through everything to add up figures: use get_sales_summary or answer_business_question for totals.`,
      inputSchema: z.object({
        from: z.iso.date().optional().describe("First order date to include, YYYY-MM-DD."),
        to: z.iso.date().optional().describe("Last order date to include, YYYY-MM-DD."),
        customer_id: z.int().positive().optional().describe("Only this customer's orders (customer_id from get_sales_summary or an earlier list_orders)."),
        product_id: z.int().positive().optional().describe("Only orders with at least one line of this product (product_id from get_sales_summary)."),
        page_size: z.int().min(1).max(MAX_PAGE_SIZE).default(20).describe(`Orders per page, 1 to ${MAX_PAGE_SIZE}.`),
        cursor: z.string().max(400).optional().describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(OrderRow),
        next_cursor: z.string().nullable().describe("Pass this as cursor, with the same filters, for the next page. Null when this is the last page."),
        total_matching: z.number().nullable().describe("How many orders match the filters (first page only)."),
      }),
      annotations: READ_ONLY,
    },
    async ({ from, to, customer_id, product_id, page_size, cursor }) => {
      if (from && to && from > to) {
        return toolError(`The period is backwards: from (${from}) is after to (${to}). Swap them and call again.`);
      }
      const filters = { from: from ?? null, to: to ?? null, customer_id: customer_id ?? null, product_id: product_id ?? null };
      try {
        const page = await forTenant(ctx, (db) => listOrders(db, ctx.orgId, filters, page_size, cursor));
        const lines = page.orders.map(
          (o) => `- ${o.order_no} | ${o.order_date} | ${o.customer} (${o.city}) | ${o.lines} line(s), ${o.units} units | ${o.order_total}`,
        );
        const heading =
          page.total_matching === null
            ? `${page.orders.length} more order(s):`
            : `${page.total_matching} order(s) match; showing the newest ${page.orders.length}:`;
        const more = page.next_cursor
          ? `\n\nMore orders: call list_orders again with the same filters and cursor "${page.next_cursor}".`
          : "\n\nThat is the last page.";
        const text = page.orders.length === 0 ? "No orders match those filters." : `${heading}\n${lines.join("\n")}${more}`;
        return { content: [{ type: "text", text }], structuredContent: { ...page } };
      } catch (error) {
        if (error instanceof BadCursorError) return toolError(error.message);
        console.error("list_orders failed:", error instanceof Error ? error.message : error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Sales summary",
      description: `Totals for a period, grouped by month, product or customer: orders, units, revenue and each group's share of the period's revenue, plus one line of totals for the whole period. Use it for overviews and trends ("how did sales go this year, month by month?", "which products sell best?", "who are our biggest customers?") and to find the customer_id or product_id that list_orders filters by. Months come oldest first (the most recent ${MAX_ROWS} at most); products and customers come biggest first, top ${MAX_ROWS} at most. For one of the fixed business questions (price changes, slow products, lapsed customers) use answer_business_question.`,
      inputSchema: z.object({
        group_by: z.enum(GROUP_BYS).describe("month, product or customer."),
        from: z.iso.date().optional().describe("First day to include, YYYY-MM-DD. Leave out to start from the first sale."),
        to: z.iso.date().optional().describe("Last day to include, YYYY-MM-DD. Leave out to include every sale up to now."),
        limit: z.int().min(1).max(MAX_ROWS).default(12).describe(`Most groups to list, 1 to ${MAX_ROWS}. The totals line always covers the whole period.`),
      }),
      outputSchema: z.object({
        group_by: z.enum(GROUP_BYS),
        period: z.object({ from: z.string().nullable(), to: z.string().nullable() }),
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), Cell)),
        totals: z.object({
          orders: z.number(),
          units: z.number(),
          revenue: z.string(),
          groups: z.number().describe("How many months, products or customers had sales in the period, listed or not."),
        }),
      }),
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }) => {
      if (from && to && from > to) {
        return toolError(`The period is backwards: from (${from}) is after to (${to}). Swap them and call again.`);
      }
      const period = { from: from ?? null, to: to ?? null };
      try {
        const summary = await forTenant(ctx, (db) => salesSummary(db, ctx.orgId, group_by, period, limit));
        const when = `${period.from ?? "the first sale"} to ${period.to ?? "now"}`;
        const { totals } = summary;
        const text =
          totals.orders === 0
            ? `No sales from ${when}, so there is nothing to summarize.`
            : `Sales by ${group_by}, ${when}: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue} across ${totals.groups} ${group_by}(s)` +
              `${summary.rows.length < totals.groups ? `; showing ${summary.rows.length}` : ""}.\n\n${markdownTable(summary.columns, summary.rows)}`;
        return { content: [{ type: "text", text }], structuredContent: { group_by, period, ...summary } };
      } catch (error) {
        console.error("get_sales_summary failed:", error instanceof Error ? error.message : error);
        return toolError(DATABASE_ERROR);
      }
    },
  );
}

// A small Markdown table for the text part of a result, which every client
// shows even if it ignores structuredContent.
function markdownTable(columns: string[], rows: Row[]): string {
  const cell = (value: unknown) => String(value ?? "").replace(/\|/g, "\\|");
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((c) => cell(row[c])).join(" | ")} |`),
  ].join("\n");
}
