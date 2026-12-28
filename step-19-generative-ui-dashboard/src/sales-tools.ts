import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { COMPARISON_NAMES, COMPARISONS, runComparison } from "./compare-designs";
import { createOrder, MAX_BACKDATE_DAYS, MAX_ORDER_LINES, MAX_QUANTITY, OrderInputError, orderDateProblem, todayUtc } from "./create-order";
import { forTenant } from "./db";
import { announceEvents } from "./event-outbox";
import { envelopeOf, type TenantContext } from "./tenant";
import { checkWriteLimit } from "./user-state";
import { MAX_FORM_CHOICES, orderFormChoices } from "./order-form";
import { BadCursorError, listOrders } from "./orders";
import { QUESTION_NAMES, QUESTIONS, runQuestion, type Row } from "./questions";
import { GROUP_BYS, salesSummary } from "./sales-summary";
import { describeSchema } from "./schema-info";
import { AMOUNTS_RULE, DATA_NOTE, dataText, logFailure, SCREEN_ROWS_RULE, toolError } from "./tool-result";
import { WIDGETS } from "./widgets";

// Stockroom's sales tools: describe_schema, answer_business_question and
// compare_designs (step 5); list_orders, get_sales_summary and create_order
// (step 6); open_order_form (step 9). list_orders, get_sales_summary and
// open_order_form also show a screen (MCP Apps widgets, src/widgets.ts).
// Each one:
// - runs only SQL written in this project (src/questions.ts, src/orders.ts,
//   src/sales-summary.ts, src/create-order.ts, src/compare-designs.ts,
//   src/schema-info.ts); the model picks names and values, never SQL;
// - works only on `ctx.orgId`, the signed-in user's company from the
//   verified token, inside forTenant (src/db.ts), which sets that company for
//   one transaction. No tool takes a company or user ID as input, and every
//   input is a strictObject, so an org_id the model adds is refused, not
//   silently dropped;
// - is marked readOnlyHint, except create_order, the one tool that writes,
//   whose transaction is the only one opened with { write: true }.

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// The most rows a list question returns, so a result stays small enough for
// the model's context.
const MAX_ROWS = 25;

// The most orders one list_orders page returns. Orders are longer than a
// summary row, so a smaller page keeps the result well inside the context.
const MAX_PAGE_SIZE = 50;

// create_order's limits (MAX_ORDER_LINES, MAX_QUANTITY, MAX_BACKDATE_DAYS)
// live in src/create-order.ts, shared with the draft order tools.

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
      inputSchema: z.strictObject({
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
        logFailure("describe_schema", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed sales questions from your company's own data, in text, for all time or for a date range. Use it for questions about revenue, products, customers, cities, categories, orders and prices, such as \"who bought the most last month?\" (best_customers, with from and to set to the first and last day of last month), and above all, as text, for what get_sales_summary doesn't cover: price changes, slow products, lapsed customers, revenue by city or category, the largest orders. It shows no screen: when the user wants to see or compare sales by month, product or customer (\"show me\", \"chart\", \"trend\", \"top 10\"), use get_sales_summary, which shows a chart; to see these figures as a dashboard (KPI cards, a forecast, rankings by city or category, tables), use show_dashboard. Pick the closest question; it can't run any other query and never takes SQL. Call order_summary first if you need the dates the data covers. " + AMOUNTS_RULE,
      inputSchema: z.strictObject({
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
        logFailure("answer_business_question", error);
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
      inputSchema: z.strictObject({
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
            .map((d) => `- ${dataText(d.label)}: flat sheet says ${dataText(show(d.flat))}; normalized says ${dataText(show(d.normalized))}`);
          text = `${question} (${comparison.label} -> ${comparison.value}): ${result.differences.length} difference(s).\n${lines.join("\n")}\n\nWhy: ${comparison.explanation}\n\n${DATA_NOTE}`;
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
        logFailure("compare_designs", error);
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

  // Shown in the OrdersTable widget (MCP Apps, src/widgets.ts): the host
  // renders the ui:// screen and hands it this result. registerAppTool is the
  // standard helper; it sets _meta.ui.resourceUri (and the older
  // "ui/resourceUri" key) on the tool. Hosts without MCP Apps ignore it and
  // show the text.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "Show orders (table)",
      description: `Shows your company's individual orders as an interactive table in the chat, newest first: order number, date, customer, number of lines, units and order total, with a Load more button the user can press for older orders. Use it when the user wants to see, browse or look up orders themselves ("show me last week's orders", "what did Quetta Grocers order?", "which orders included cooking oil?"). Filter by a date range, a customer_id or a product_id (get them from get_sales_summary). Each page has at most ${MAX_PAGE_SIZE} orders; if next_cursor is not null there are more, and the table's Load more fetches them, so only call again with the same filters and that cursor if you need those orders yourself. It is not for totals or trends: for those use get_sales_summary (a chart), show_dashboard (several figures at once) or answer_business_question, and don't page through everything to add up figures. ${SCREEN_ROWS_RULE} ${AMOUNTS_RULE}`,
      inputSchema: z.strictObject({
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
        filters: z
          .object({ from: z.string().nullable(), to: z.string().nullable(), customer_id: z.number().nullable(), product_id: z.number().nullable() })
          .describe("The filters this page was made with. The next page must use the same ones."),
        page_size: z.number(),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    async ({ from, to, customer_id, product_id, page_size, cursor }) => {
      if (from && to && from > to) {
        return toolError(`The period is backwards: from (${from}) is after to (${to}). Swap them and call again.`);
      }
      const filters = { from: from ?? null, to: to ?? null, customer_id: customer_id ?? null, product_id: product_id ?? null };
      try {
        const page = await forTenant(ctx, (db) => listOrders(db, ctx.orgId, filters, page_size, cursor, ctx.userId));
        const lines = page.orders.map(
          (o) => `- ${o.order_no} | ${o.order_date} | ${dataText(o.customer)} (${dataText(o.city)}) | ${o.lines} line(s), ${o.units} units | ${o.order_total}`,
        );
        const heading =
          page.total_matching === null
            ? `${page.orders.length} more order(s):`
            : `${page.total_matching} order(s) match; showing the newest ${page.orders.length}:`;
        const more = page.next_cursor
          ? `\n\nMore orders: call list_orders again with the same filters and cursor "${page.next_cursor}".`
          : "\n\nThat is the last page.";
        const text = page.orders.length === 0 ? "No orders match those filters." : `${heading}\n${lines.join("\n")}${more}\n\n${DATA_NOTE}`;
        // filters and page_size let the widget ask for the next page itself
        // (its Load more button) without relying on the host to pass it the
        // tool's arguments.
        return { content: [{ type: "text", text }], structuredContent: { ...page, filters, page_size } };
      } catch (error) {
        if (error instanceof BadCursorError) return toolError(error.message);
        logFailure("list_orders", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // Shown in the SalesChart widget (src/widgets.ts).
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales chart",
      description: `Shows your company's sales totals as a bar chart in the chat, grouped by month (a trend, oldest first), by product or by customer (a ranking, biggest first): orders, units, revenue and each group's share of the period's revenue, plus the totals for the whole period. Use it when the user wants one breakdown: a trend by month or a ranking of products or customers ("how did sales go this year, month by month?", "chart our best-selling products", "who are our biggest customers?", "compare this quarter's months"), and to find the customer_id or product_id that list_orders and create_order use. When they want several figures together (headline numbers against the period before, progress to the monthly target, a forecast, sales by city or category), use show_dashboard instead. Months: the most recent ${MAX_ROWS} at most; products and customers: top ${MAX_ROWS} at most. It sums orders, it doesn't list them: for individual orders use list_orders (a table). For price changes, slow products, lapsed customers or revenue by city or category, use show_dashboard to show them, or answer_business_question for text. ${SCREEN_ROWS_RULE} ${AMOUNTS_RULE}`,
      inputSchema: z.strictObject({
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
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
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
        logFailure("get_sales_summary", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // ------------------------------------------------------- the order form

  const FormCustomer = z.object({ customer_id: z.number(), name: z.string(), city: z.string() });
  const FormProduct = z.object({ product_id: z.number(), name: z.string(), category: z.string(), list_price: z.string() });
  const FormLine = z.strictObject({
    product_id: z.int().positive().describe("The product (product_id from get_sales_summary)."),
    quantity: z.int().min(1).max(MAX_QUANTITY).describe(`How many units, 1 to ${MAX_QUANTITY}.`),
  });

  // Opens the OrderForm widget (src/widgets.ts), where the person picks the
  // customer, products and quantities and presses "Create order"; the widget
  // then calls create_order through the host. This tool only reads: it
  // creates nothing, so showing the form can never record an order. (Pointing
  // create_order itself at the form would create an order just to show it.)
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Order form (fill in an order)",
      description: `Shows an order form in the chat, with your company's customers and products (up to ${MAX_FORM_CHOICES} of each) and their list prices, where the user picks the customer, products and quantities and presses Create order themselves. Use it when the user wants to enter or place an order but hasn't given every detail ("I want to place an order", "new order for Quetta Grocers", "let me fill in an order"): open the form instead of asking for the details one question at a time. Pass customer_id or lines for anything the user already said. Opening it creates nothing; the order is only created when the user presses Create order, so never call create_order for an order the user is entering in the form. If the user says they can't see a form, ask them for the customer, products and quantities and use create_order. ${AMOUNTS_RULE}`,
      inputSchema: z.strictObject({
        customer_id: z.int().positive().optional().describe("Fill in this customer (customer_id from get_sales_summary or list_orders)."),
        lines: z.array(FormLine).max(MAX_ORDER_LINES).optional().describe(`Fill in these lines, at most ${MAX_ORDER_LINES}.`),
      }),
      outputSchema: z.object({
        customers: z.array(FormCustomer),
        products: z.array(FormProduct),
        truncated: z.boolean().describe(`True if the company has more than ${MAX_FORM_CHOICES} customers or products, so some aren't listed.`),
        today: z.string(),
        prefill: z.object({
          customer_id: z.number().nullable(),
          lines: z.array(z.object({ product_id: z.number(), quantity: z.number() })),
        }),
        limits: z.object({ max_lines: z.number(), max_quantity: z.number(), max_backdate_days: z.number() }),
      }),
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    async ({ customer_id, lines }) => {
      try {
        const choices = await forTenant(ctx, (db) => orderFormChoices(db, ctx.orgId));
        const today = new Date().toISOString().slice(0, 10);
        // Only prefill what is in this company's lists; anything else is
        // dropped, and the person picks it in the form.
        const customerIds = new Set(choices.customers.map((c) => c.customer_id));
        const productIds = new Set(choices.products.map((p) => p.product_id));
        const prefill = {
          customer_id: customer_id !== undefined && customerIds.has(customer_id) ? customer_id : null,
          lines: (lines ?? []).filter((l) => productIds.has(l.product_id)),
        };
        const text =
          choices.customers.length === 0 || choices.products.length === 0
            ? "Your company has no customers or no products yet, so there is nothing to put on an order."
            : `Opened the order form with ${choices.customers.length} customer(s) and ${choices.products.length} product(s)` +
              `${choices.truncated ? ` (the first ${MAX_FORM_CHOICES} of each, by name)` : ""}. ` +
              "The user fills it in and presses Create order; nothing is recorded until then. " +
              "If the user can't see a form, ask them for the customer, products and quantities and use create_order.";
        return {
          content: [{ type: "text", text }],
          structuredContent: {
            ...choices,
            today,
            prefill,
            limits: { max_lines: MAX_ORDER_LINES, max_quantity: MAX_QUANTITY, max_backdate_days: MAX_BACKDATE_DAYS },
          },
        };
      } catch (error) {
        logFailure("open_order_form", error);
        return toolError(DATABASE_ERROR);
      }
    },
  );

  // ---------------------------------------------------------------- writes

  server.registerTool(
    "create_order",
    {
      title: "Create an order (no screen)",
      description: `Records a new sales order for one of your company's customers: the customer, the order date and 1 to ${MAX_ORDER_LINES} lines (a product and a quantity each). Each line's price is the product's current list price, taken from the database; you can't set prices. It returns the new order number and the saved lines with their prices and total. It shows no screen. Use it only when the user has given the customer and every product and quantity in the chat and clearly asks to record the sale, and first confirm them with the user, because every call creates a new order. If details are missing, or the user wants to fill in the order themselves, use open_order_form (a form) instead. Look up customer_id with get_sales_summary (group_by customer) or list_orders, and product_id with find_products or get_sales_summary (group_by product); a product that has never sold is only in find_products. If it fails with "couldn't answer", check list_orders for the order before trying again, so it isn't recorded twice. ${AMOUNTS_RULE}`,
      // strictObject: a field this tool doesn't know (say, a unit_price the
      // model made up) is refused, not silently dropped.
      inputSchema: z.strictObject({
        customer_id: z.int().positive().describe("The customer buying (customer_id from get_sales_summary or list_orders)."),
        order_date: z.iso
          .date()
          .optional()
          .describe(`The sale's date, YYYY-MM-DD: today or up to ${MAX_BACKDATE_DAYS} days back. Leave out for today.`),
        lines: z
          .array(
            z.strictObject({
              product_id: z.int().positive().describe("The product sold (product_id from get_sales_summary)."),
              quantity: z.int().min(1).max(MAX_QUANTITY).describe(`How many units, 1 to ${MAX_QUANTITY}.`),
            }),
          )
          .min(1)
          .max(MAX_ORDER_LINES)
          .describe(`The order's lines, 1 to ${MAX_ORDER_LINES}, each product at most once.`),
      }),
      outputSchema: z.object({
        order_no: z.string(),
        order_date: z.string(),
        customer: z.string(),
        city: z.string(),
        lines: z.array(z.record(z.string(), Cell)).describe("Each line: product, quantity, unit_price (the list price copied at sale time) and line_total."),
        units: z.number(),
        order_total: z.string(),
      }),
      // It adds a new order and changes nothing that exists (not
      // destructive), but calling it twice records two orders (not
      // idempotent).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer_id, order_date, lines }) => {
      // Rate limit first (step 11): a refused call changes nothing.
      const limited = await checkWriteLimit(ctx, "create_order");
      if (limited) return limited;
      // Rules a schema can't express, checked before touching the database,
      // each with a message that says how to fix the call.
      const date = order_date ?? todayUtc();
      const dateProblem = orderDateProblem(date);
      if (dateProblem) return toolError(dateProblem);
      const seen = new Set<number>();
      const repeated = lines.map((l) => l.product_id).filter((id) => seen.has(id) || !seen.add(id));
      if (repeated.length > 0) {
        return toolError(
          `Product ${[...new Set(repeated)].join(", ")} appears on more than one line. Put each product on one line with the total quantity, then call again.`,
        );
      }

      try {
        const order = await forTenant(ctx, (db) => createOrder(db, ctx.orgId, { customer_id, order_date: date, lines }, ctx), { write: true });
        // Committed: now tell the event queue (never fails the call).
        await announceEvents(envelopeOf(ctx));
        const text =
          `Created order ${order.order_no} for ${dataText(order.customer)} (${dataText(order.city)}) on ${order.order_date}: ` +
          `${order.lines.length} line(s), ${order.units} units, total ${order.order_total}.\n\n` +
          markdownTable(["product", "quantity", "unit_price", "line_total"], order.lines);
        return { content: [{ type: "text", text }], structuredContent: { ...order } };
      } catch (error) {
        if (error instanceof OrderInputError) return toolError(error.message);
        logFailure("create_order", error);
        return toolError(
          "The order couldn't be saved just now, and nothing was recorded. Check list_orders to confirm, then try again in a moment.",
        );
      }
    },
  );
}

// A small Markdown table for the text part of a result, which every client
// shows even if it ignores structuredContent. Its cells hold stored data
// (customer and product names), so each is one line of plain text with "|"
// escaped, and the table ends with DATA_NOTE (step 16, src/tool-result.ts).
export function markdownTable(columns: string[], rows: Row[]): string {
  const cell = (value: unknown) => dataText(value).replace(/\|/g, "\\|");
  return [
    `| ${columns.join(" | ")} |`,
    `| ${columns.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${columns.map((c) => cell(row[c])).join(" | ")} |`),
    "",
    DATA_NOTE,
  ].join("\n");
}
