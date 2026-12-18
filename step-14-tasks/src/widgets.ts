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

interface Widget {
  name: WidgetName;
  uri: string;
  title: string;
  description: string;
}

export const WIDGETS = {
  ordersTable: {
    name: "orders-table",
    uri: "ui://stockroom/orders-table.html",
    title: "Orders table",
    description: "Shown by list_orders: an interactive table of your company's individual orders, with Load more for older ones.",
  },
  salesChart: {
    name: "sales-chart",
    uri: "ui://stockroom/sales-chart.html",
    title: "Sales chart",
    description: "Shown by get_sales_summary: a bar chart of your company's sales totals by month (a trend) or by product or customer (a ranking).",
  },
  orderForm: {
    name: "order-form",
    uri: "ui://stockroom/order-form.html",
    title: "Order form",
    description: "Shown by open_order_form: a form where the user picks a customer, products and quantities and creates the order themselves.",
  },
  taskStatus: {
    name: "task-status",
    uri: "ui://stockroom/task-status.html",
    title: "Task status",
    description: "Shown by generate_sales_report: a progress screen that follows the report through its stages, then shows the finished report.",
  },
} as const satisfies Record<string, Widget>;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(
      server,
      widget.title,
      widget.uri,
      {
        description: widget.description,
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
