import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Sends requests straight to this Worker's fetch handler, with no network.
function connectClient(): Promise<Client> {
  const client = new Client({ name: "step-01-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (url, init) => {
      // A real client's HTTP stack sets Host; a Request built in a test does not,
      // and the handler rejects requests without one.
      const request = new Request(url, init);
      request.headers.set("Host", "localhost");
      return exports.default.fetch(request);
    },
  });
  return client.connect(transport).then(() => client);
}

describe("learn-mcp-step-01", () => {
  it("lists the greet and get_time tools", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps no state between 20 concurrent greet calls", async () => {
    const client = await connectClient();
    const names = Array.from({ length: 20 }, (_, i) => `Person ${i + 1}`);

    // All 20 calls are in flight at once. If anything about a request leaked
    // into module scope, some responses would carry another request's name.
    const results = await Promise.all(
      names.map((name) => client.callTool({ name: "greet", arguments: { name } })),
    );

    results.forEach((result, i) => {
      expect(result.structuredContent).toEqual({
        greeting: `Hello, ${names[i]}! Welcome to Stockroom.`,
      });
    });
  });

  it("returns a clear error for an unknown timezone", async () => {
    const client = await connectClient();
    const result = await client.callTool({
      name: "get_time",
      arguments: { timezone: "Mars/Olympus" },
    });
    expect(result.isError).toBe(true);
  });
});
