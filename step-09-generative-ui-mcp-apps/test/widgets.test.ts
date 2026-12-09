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

  it("serves every company the same HTML: the screens hold no company's data", async () => {
    for (const widget of widgets) {
      const a = await (await connectAs(newIdentity("admin"))).readResource({ uri: widget.uri });
      const b = await (await connectAs(newIdentity("member"))).readResource({ uri: widget.uri });
      expect(a.contents).toEqual(b.contents);
    }
  });
});
