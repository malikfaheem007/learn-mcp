import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Sends requests straight to this Worker's fetch handler, with no network.
function connectClient(): Promise<Client> {
  const client = new Client({ name: "step-03-test", version: "1.0.0" });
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

const MISSING_ID = "00000000-0000-4000-8000-000000000000";

describe("learn-mcp-step-03 notes tools", () => {
  it("lists exactly the four notes tools", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);
  });

  it("marks read tools read-only and delete_note destructive", async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
    expect(byName.list_notes?.readOnlyHint).toBe(true);
    expect(byName.get_note?.readOnlyHint).toBe(true);
    expect(byName.create_note?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.destructiveHint).toBe(true);
  });

  it("creates, lists, reads and deletes a note through separate requests", async () => {
    // A new client per call stands in for a different copy of the Worker:
    // the note must come from KV, not from anything kept in memory.
    const created = await (await connectClient()).callTool({
      name: "create_note",
      arguments: { title: "Karachi Foods", body: "Called Ali, wants a price list on Friday." },
    });
    expect(created.isError).toBeFalsy();
    const { id } = created.structuredContent as { id: string };

    const listed = await (await connectClient()).callTool({ name: "list_notes", arguments: {} });
    const { notes } = listed.structuredContent as { notes: { id: string; title: string }[] };
    expect(notes).toContainEqual(expect.objectContaining({ id, title: "Karachi Foods" }));

    const read = await (await connectClient()).callTool({ name: "get_note", arguments: { id } });
    expect(read.structuredContent).toMatchObject({
      id,
      title: "Karachi Foods",
      body: "Called Ali, wants a price list on Friday.",
    });

    const deleted = await (await connectClient()).callTool({ name: "delete_note", arguments: { id } });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    const after = await (await connectClient()).callTool({ name: "get_note", arguments: { id } });
    expect(after.isError).toBe(true);
  });

  it("returns a recoverable error for a note that does not exist", async () => {
    const client = await connectClient();
    for (const name of ["get_note", "delete_note"]) {
      const result = await client.callTool({ name, arguments: { id: MISSING_ID } });
      expect(result.isError).toBe(true);
      const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
      expect(text).toContain("list_notes");
    }
  });

  it("rejects invalid input with a tool error instead of crashing", async () => {
    const client = await connectClient();
    const badId = await client.callTool({ name: "get_note", arguments: { id: "not-an-id" } });
    expect(badId.isError).toBe(true);
    const emptyTitle = await client.callTool({
      name: "create_note",
      arguments: { title: "", body: "text" },
    });
    expect(emptyTitle.isError).toBe(true);
  });

  it("filters list_notes by tag", async () => {
    const client = await connectClient();
    const tagged = await client.callTool({
      name: "create_note",
      arguments: { title: "Tagged", body: "x", tags: ["Karachi", "follow-up"] },
    });
    // Tags are cleaned up to lowercase.
    expect((tagged.structuredContent as { tags: string[] }).tags).toEqual(["karachi", "follow-up"]);
    const { id } = tagged.structuredContent as { id: string };

    const listed = await client.callTool({ name: "list_notes", arguments: { tag: "karachi", limit: 50 } });
    const { notes } = listed.structuredContent as { notes: { id: string; tags: string[] }[] };
    expect(notes.map((n) => n.id)).toContain(id);
    expect(notes.every((n) => n.tags.includes("karachi"))).toBe(true);
  });

  it("rejects a badly formed tag", async () => {
    const client = await connectClient();
    const result = await client.callTool({
      name: "create_note",
      arguments: { title: "Bad tag", body: "x", tags: ["has spaces!"] },
    });
    expect(result.isError).toBe(true);
  });

  it("keeps no state between 20 concurrent create_note calls", async () => {
    const client = await connectClient();
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${i + 1}`);
    // All 20 calls are in flight at once. If anything about a request leaked
    // into module scope, some responses would carry another request's title.
    const results = await Promise.all(
      titles.map((title) => client.callTool({ name: "create_note", arguments: { title, body: "x" } })),
    );
    results.forEach((result, i) => {
      expect((result.structuredContent as { title: string }).title).toBe(titles[i]);
    });
  });
});
