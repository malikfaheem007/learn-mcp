import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { describe, expect, it } from "vitest";
import { WIDGETS } from "../src/widgets";
import { WIDGET_HTML } from "../widgets/dist/widgets";
import { connectAs, newIdentity } from "./helpers";

// The MCP Apps screens (src/widgets.ts, widgets/): each is a ui:// resource
// whose HTML the host renders in a sandboxed iframe. These tests read them the
// way Claude and ChatGPT do, over MCP.

const widgets = Object.values(WIDGETS);

// The most a widget may weigh. Each starts at about 450 KB (React and the MCP
// Apps App class); scripts/build-widgets.ts warns at the same limit.
const MAX_BYTES = 600 * 1024;

async function readWidget(uri: string) {
  const client = await connectAs(newIdentity("member"));
  const { contents } = await client.readResource({ uri });
  expect(contents).toHaveLength(1);
  const [content] = contents;
  return { mimeType: content.mimeType, text: "text" in content ? content.text : "" };
}

describe("widgets: ui:// resources", () => {
  it("lists every widget as an MCP Apps resource", async () => {
    const client = await connectAs(newIdentity("member"));
    const { resources } = await client.listResources();
    for (const widget of widgets) {
      const listed = resources.find((r) => r.uri === widget.uri);
      expect(listed, widget.uri).toBeDefined();
      expect(listed?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(listed?.mimeType).toBe("text/html;profile=mcp-app");
    }
  });

  it("has a built HTML file for every widget the server registers", () => {
    expect(Object.keys(WIDGET_HTML).sort()).toEqual(widgets.map((w) => w.name).sort());
  });

  it.each(widgets)("$uri: reads as one self-contained HTML page", async (widget) => {
    const { mimeType, text } = await readWidget(widget.uri);
    expect(mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(text.toLowerCase().startsWith("<!doctype html>")).toBe(true);
    // The sandbox blocks anything loaded from elsewhere, so the build must
    // have inlined every script and stylesheet: no script or link pointing at
    // a file, and no attribute or CSS url() pointing at another origin.
    expect(text).not.toMatch(/<script[^>]*\ssrc\s*=/i);
    expect(text).not.toMatch(/<link[^>]*rel\s*=\s*["']?(stylesheet|modulepreload)/i);
    expect(text).not.toMatch(/\s(src|href)\s*=\s*["']?(https?:)?\/\//i);
    expect(text).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(MAX_BYTES);
  });

  it("describes each screen by what the tool that shows it shows", () => {
    expect(WIDGETS.ordersTable.description).toMatch(/^Shown by list_orders:.*table/);
    expect(WIDGETS.salesChart.description).toMatch(/^Shown by get_sales_summary:.*chart/);
    expect(WIDGETS.orderForm.description).toMatch(/^Shown by open_order_form:.*form/);
    expect(WIDGETS.taskStatus.description).toMatch(/^Shown by generate_sales_report:.*progress screen/);
    expect(WIDGETS.dashboard.description).toMatch(/^Shown by show_dashboard:.*dashboard/);
    expect(WIDGETS.draftCard.description).toMatch(/^Shown by view_draft:.*card/);
    expect(WIDGETS.importStatus.description).toMatch(/^Shown by get_import_status:.*status screen/);
  });

  it("serves every company the same HTML: the screens hold no company's data", async () => {
    for (const widget of widgets) {
      const a = await (await connectAs(newIdentity("admin"))).readResource({ uri: widget.uri });
      const b = await (await connectAs(newIdentity("member"))).readResource({ uri: widget.uri });
      expect(a.contents).toEqual(b.contents);
    }
  });
});

// The model picks a screen only from tools/list: each tool's title and
// description. So these tests pin the words it relies on. Each screen tool
// names its screen, links the right ui:// resource and points at the other
// tool for the other kind of request; the text-only tools say they show no
// screen and point at the one that does. The real check is a person asking in
// Claude and ChatGPT (the prompts in NOTES.md); this keeps a later edit from
// quietly blurring the descriptions.
describe("widgets: which tool shows which screen", () => {
  const SCREENS = [
    { tool: "list_orders", uri: WIDGETS.ordersTable.uri, title: /table/, screen: /table/, other: /get_sales_summary/ },
    { tool: "get_sales_summary", uri: WIDGETS.salesChart.uri, title: /chart/, screen: /bar chart/, other: /list_orders \(a table\)/ },
    { tool: "open_order_form", uri: WIDGETS.orderForm.uri, title: /form/, screen: /order form/, other: /never call create_order/ },
    { tool: "generate_sales_report", uri: WIDGETS.taskStatus.uri, title: /progress screen/, screen: /progress screen/, other: /use get_sales_summary instead/ },
    { tool: "show_dashboard", uri: WIDGETS.dashboard.uri, title: /dashboard/, screen: /sales dashboard/, other: /get_sales_summary is enough/ },
    { tool: "view_draft", uri: WIDGETS.draftCard.uri, title: /card/, screen: /draft card/, other: /add_to_draft/ },
    { tool: "get_import_status", uri: WIDGETS.importStatus.uri, title: /status screen/, screen: /status screen/, other: /bulk_import_orders/ },
  ];

  async function listedTools() {
    const client = await connectAs(newIdentity("member"));
    return (await client.listTools()).tools;
  }

  it.each(SCREENS)("$tool: links its screen and says what it shows", async ({ tool, uri, title, screen, other }) => {
    const listed = (await listedTools()).find((t) => t.name === tool);
    expect(listed, tool).toBeDefined();
    expect(listed?._meta?.ui).toMatchObject({ resourceUri: uri });
    expect(listed?.description).toMatch(/^Shows /);
    expect(listed?.description).toMatch(screen);
    expect(listed?.title).toMatch(title);
    expect(listed?.description).toMatch(other);
  });

  it("each screen is linked to exactly one tool", async () => {
    const uris = (await listedTools()).map((t) => (t._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri).filter(Boolean);
    expect(uris.sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
  });

  it("the text-only tools say they show no screen and point at the one that does", async () => {
    const tools = await listedTools();
    const create = tools.find((t) => t.name === "create_order");
    expect(create?._meta?.ui).toBeUndefined();
    expect(create?.title).toMatch(/no screen/);
    expect(create?.description).toMatch(/shows no screen/);
    expect(create?.description).toMatch(/use open_order_form \(a form\)/);

    const answer = tools.find((t) => t.name === "answer_business_question");
    expect(answer?._meta?.ui).toBeUndefined();
    expect(answer?.description).toMatch(/shows no screen/);
    expect(answer?.description).toMatch(/use get_sales_summary, which shows a chart/);
  });
});
