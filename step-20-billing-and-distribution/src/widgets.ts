import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { WIDGET_HTML, type WidgetName } from "../widgets/dist/widgets";

// Stockroom's screens (MCP Apps, step 9). Each widget is a ui:// resource: one
// self-contained HTML file (React and CSS inlined) built from widgets/<name>/
// by `npm run build:widgets`. A tool points at one with
// _meta.ui.resourceUri; the host (Claude, ChatGPT) reads the resource,
// renders it in a sandboxed iframe and hands it the tool's result.
//
// Only the standard MCP Apps APIs from @modelcontextprotocol/ext-apps, so the
// same screens work in every host that supports the extension. A host that
// doesn't ignores the pointer and shows the tool's text, which every tool
// still returns (book lesson 20.9).
//
// The HTML is the same for every user and holds no company data: the data
// only ever arrives in the tool result, which the host passes to the widget
// for the signed-in user's own call. So unlike a caller-dependent result,
// these resources need no private caching.

// Step 19: every widget is now built from one small library of parts
// (widgets/shared/ui/). PARTS describes each part for the model: what it
// shows and when it is the right one, so a description can say "a KPI card"
// or "a table" and mean the same thing everywhere. The names match
// PART_NAMES in widgets/shared/ui/parts.ts (test/unit/widget-parts.test.ts
// checks it); src/ can't import widget code, so the list is kept here too.
export const PARTS = {
  "kpi-card": {
    title: "KPI card",
    description:
      'One headline number (revenue, orders, units, average order value), with its change from the previous period and its progress towards a target. Right for "how much", "are we up or down" and "are we on track"; wrong for anything with more than a few numbers.',
  },
  "data-table": {
    title: "Table",
    description:
      "Rows of individual records (orders, customers, products), one column per field, with Load more for long lists. Right when the user wants to see or look up the records themselves; wrong for totals or trends, which a chart shows better.",
  },
  "bar-chart": {
    title: "Bar chart",
    description:
      "Revenue as bars: one column per month for a trend, or one row per product, customer, city or category for a ranking, biggest first. Forecast months are hatched and labelled as estimates. Right for overviews, trends and comparisons; wrong for looking up one order.",
  },
  "form-panel": {
    title: "Form",
    description:
      "A form the user fills in and sends themselves (an order). Right when the user wants to enter or change something with their own hands; the model never sends it for them.",
  },
  "report-view": {
    title: "Report view",
    description:
      "The state of work that takes a while (a report, an import, a task): a status badge, a progress bar that moves with the work's steps, then the finished result. Right for long jobs; wrong for a quick answer, which a chart or a KPI card gives at once.",
  },
} as const satisfies Record<string, { title: string; description: string }>;

export type PartName = keyof typeof PARTS;

interface Widget {
  name: WidgetName;
  uri: string;
  title: string;
  description: string;
  // The library parts the screen is made of.
  parts: readonly PartName[];
}

export const WIDGETS = {
  ordersTable: {
    name: "orders-table",
    uri: "ui://stockroom/orders-table.html",
    title: "Orders table",
    description:
      "Shown by list_orders: an interactive table of your company's individual orders (number, date, customer, lines, units, total), newest first, with Load more for older ones. Pick it to see or look up orders themselves; for totals or a trend the sales chart is better.",
    parts: ["data-table"],
  },
  salesChart: {
    name: "sales-chart",
    uri: "ui://stockroom/sales-chart.html",
    title: "Sales chart",
    description:
      "Shown by get_sales_summary: KPI cards for the period's revenue, orders and units, and a bar chart of your company's sales by month (a trend) or by product or customer (a ranking). Pick it for an overview, a trend or a comparison; for the orders behind the figures the orders table is better.",
    parts: ["kpi-card", "bar-chart"],
  },
  orderForm: {
    name: "order-form",
    uri: "ui://stockroom/order-form.html",
    title: "Order form",
    description:
      "Shown by open_order_form: a form where the user picks a customer, products and quantities and creates the order themselves. Pick it whenever the user wants to enter an order; the model never creates it for them.",
    parts: ["form-panel"],
  },
  taskStatus: {
    name: "task-status",
    uri: "ui://stockroom/task-status.html",
    title: "Task status",
    description:
      "Shown by generate_sales_report: a progress screen (report view) that follows the report through its stages, then shows the finished report as KPI cards and rankings of the top products and customers. Pick it for a report over many months; for a quick look at the same months the sales chart is faster.",
    parts: ["report-view", "kpi-card", "bar-chart"],
  },
  dashboard: {
    name: "dashboard",
    uri: "ui://stockroom/dashboard.html",
    title: "Sales dashboard",
    description:
      "Shown by show_dashboard: a dashboard of up to six panels for one period, the ones the model chose for the user's question: KPI cards with the change from the period before or progress to the monthly target, bar charts of trends, rankings and a forecast (estimates hatched), and short tables. Pick it for several figures at once, a target or a forecast; for one breakdown on its own the sales chart is enough.",
    parts: ["kpi-card", "bar-chart", "data-table"],
  },
  draftCard: {
    name: "draft-card",
    uri: "ui://stockroom/draft-card.html",
    title: "Draft order card",
    description:
      "Shown by view_draft: a card with the user's draft order (customer, date, products with today's list prices, the estimated total) and what must be fixed before it can be submitted. Pick it to show what is in the draft so far; to enter a whole order at once the order form is better.",
    parts: ["kpi-card", "data-table"],
  },
  importStatus: {
    name: "import-status",
    uri: "ui://stockroom/import-status.html",
    title: "Import status",
    description:
      "Shown by get_import_status: a status screen (report view) for a bulk order import: saved, failed and remaining rows, why rows failed, and a Check again button while it runs. Pick it to follow an import; for the orders it saved the orders table is better.",
    parts: ["report-view", "kpi-card", "data-table"],
  },
  planCard: {
    name: "plan-card",
    uri: "ui://stockroom/plan-card.html",
    title: "Plan and usage",
    description:
      "Shown by get_my_plan: your company's plan and this month's usage against its limits (tool calls, report-months, imported rows), as KPI cards with a meter each, and when the counts start again. It only shows: there is no checkout in it. Pick it whenever the user asks about their plan, usage or limits.",
    parts: ["kpi-card"],
  },
} as const satisfies Record<string, Widget>;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      {
        // What it shows, which parts it is made of, and when another screen is
        // better: the words the model reads when it thinks about the screen.
        description: `${widget.description} Made of: ${widget.parts.map((p) => PARTS[p].title.toLowerCase()).join(", ")}.`,
        mimeType: RESOURCE_MIME_TYPE,
        // No csp: the widgets load nothing and call nothing outside the
        // chat, so the host's default (block every outside origin) is right.
        // Data and actions go through the host to this server's own tools.
        _meta: { ui: { prefersBorder: true } },
      },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: WIDGET_HTML[widget.name] }],
      }),
    );
  }
}
