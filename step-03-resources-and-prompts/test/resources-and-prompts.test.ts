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

async function createNote(title: string, body: string, tags: string[] = []): Promise<string> {
  const result = await (await connectClient()).callTool({
    name: "create_note",
    arguments: { title, body, tags },
  });
  return (result.structuredContent as { id: string }).id;
}

describe("learn-mcp-step-03 resources", () => {
  it("offers the note://{id} resource template", async () => {
    const client = await connectClient();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("lists a new note as a resource and reads it back, through separate requests", async () => {
    const id = await createNote("Karachi Foods", "Called Ali, wants a price list on Friday.", ["karachi"]);

    const { resources } = await (await connectClient()).listResources();
    expect(resources).toContainEqual(
      expect.objectContaining({ uri: `note://${id}`, name: "Karachi Foods" }),
    );

    const { contents } = await (await connectClient()).readResource({ uri: `note://${id}` });
    const text = (contents[0] as { text: string }).text;
    expect(text).toContain("# Karachi Foods");
    expect(text).toContain("Called Ali, wants a price list on Friday.");
    expect(text).toContain("Tags: karachi");
  });

  it("drops a deleted note from the resource list", async () => {
    const id = await createNote("Short-lived", "x");
    await (await connectClient()).callTool({ name: "delete_note", arguments: { id } });
    const { resources } = await (await connectClient()).listResources();
    expect(resources.map((r) => r.uri)).not.toContain(`note://${id}`);
  });

  it("returns an error for a note that does not exist", async () => {
    const client = await connectClient();
    await expect(
      client.readResource({ uri: "note://00000000-0000-4000-8000-000000000000" }),
    ).rejects.toThrow();
    await expect(client.readResource({ uri: "note://not-an-id" })).rejects.toThrow();
  });
});

describe("learn-mcp-step-03 prompt", () => {
  it("lists summarize_notes with an optional tag argument", async () => {
    const client = await connectClient();
    const { prompts } = await client.listPrompts();
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.arguments).toContainEqual(expect.objectContaining({ name: "tag", required: false }));
  });

  it("builds a message that points the model at the notes tools", async () => {
    const client = await connectClient();
    const all = await client.getPrompt({ name: "summarize_notes", arguments: {} });
    const allText = (all.messages[0]?.content as { text: string }).text;
    expect(allText).toContain("all my account notes");
    expect(allText).toContain("list_notes");
    expect(allText).toContain("get_note");

    const tagged = await client.getPrompt({ name: "summarize_notes", arguments: { tag: "Karachi" } });
    const taggedText = (tagged.messages[0]?.content as { text: string }).text;
    expect(taggedText).toContain('tagged "karachi"');
  });
});
