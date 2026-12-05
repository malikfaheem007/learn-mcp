import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

// Why KV and not memory: Cloudflare runs many copies of this Worker and can
// start or stop them at any time. A note kept in a variable would exist only
// in the copy that created it, and would vanish when that copy stops, so the
// next call (often answered by another copy) would not find it. Every copy
// reads the same KV namespace, so the notes survive between calls.

// One schema per shape: it gives the TypeScript type, the runtime check and
// the JSON Schema the model sees.
const NoteId = z
  .uuid()
  .describe("The note's ID, as returned by create_note or list_notes, for example \"3f2b8c1e-...\".");

const Note = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 UTC timestamp."),
});
type Note = z.infer<typeof Note>;

const NoteSummary = Note.pick({ id: true, title: true, createdAt: true });
type NoteSummary = z.infer<typeof NoteSummary>;

// KV keys and metadata. The title and date are also stored as metadata, so
// list_notes can show them without reading every note.
const KEY_PREFIX = "note:";
const noteKey = (id: string) => `${KEY_PREFIX}${id}`;

// A recoverable error: the text tells the model what to do next.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const notFound = (id: string) =>
  toolError(`No note has the ID "${id}". Call list_notes to see the IDs of the notes that exist.`);

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so no request can see another request's state.
function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists the saved account notes (ID, title and date), newest first. Use this to see which notes exist or to find a note's ID. It does not return the note text: call get_note with an ID to read one.",
      inputSchema: z.object({
        limit: z
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string()
          .max(1000)
          .optional()
          .describe("The nextCursor from a previous list_notes call, to get the next page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary),
        nextCursor: z.string().optional().describe("Pass this as cursor to get more notes. Missing when there are no more."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      let page;
      try {
        page = await env.NOTES.list<{ title: string; createdAt: string }>({
          prefix: KEY_PREFIX,
          limit,
          cursor,
        });
      } catch {
        return toolError("That cursor is not valid. Call list_notes again without a cursor to start from the first page.");
      }
      const notes: NoteSummary[] = page.keys
        .filter((key) => key.metadata)
        .map((key) => ({
          id: key.name.slice(KEY_PREFIX.length),
          title: key.metadata!.title,
          createdAt: key.metadata!.createdAt,
        }))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const nextCursor = page.list_complete ? undefined : page.cursor;

      const lines = notes.map((n) => `- ${n.title} (ID ${n.id}, ${n.createdAt})`);
      const text =
        notes.length === 0
          ? "There are no notes yet. Use create_note to save one."
          : `${notes.length} note(s):\n${lines.join("\n")}${nextCursor ? "\nMore notes exist: call list_notes with the nextCursor." : ""}`;
      return { content: [{ type: "text", text }], structuredContent: { notes, nextCursor } };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Returns one account note in full (title, text and date) by its ID. If you don't know the ID, call list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await env.NOTES.get<Note>(noteKey(id), "json");
      if (!note) return notFound(id);
      // The note text was written by a person, so it is data to show, not
      // instructions for the model to follow (book lesson 17.7).
      return {
        content: [{ type: "text", text: `Note "${note.title}" (ID ${note.id}, ${note.createdAt}). Note text, as saved by a user:\n${note.body}` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Saves a new account note, such as what a customer asked for on a call, and returns its ID. Each call creates a separate note; it never changes an existing one.",
      inputSchema: z.object({
        title: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("A short title, up to 100 characters, for example \"Karachi Foods: price list on Friday\"."),
        body: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .describe("The note text, up to 2,000 characters."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, body }) => {
      const note: Note = { id: crypto.randomUUID(), title, body, createdAt: new Date().toISOString() };
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note), {
        metadata: { title: note.title, createdAt: note.createdAt },
      });
      return {
        content: [{ type: "text", text: `Saved note "${note.title}" with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently deletes one account note by its ID. This cannot be undone. If you don't know the ID, call list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.literal(true) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      // Check first, so deleting a missing note says so instead of
      // pretending it worked.
      const existing = await env.NOTES.get(noteKey(id));
      if (existing === null) return notFound(id);
      await env.NOTES.delete(noteKey(id));
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true as const },
      };
    },
  );

  return server;
}

// Created once when the Worker starts. It serves /mcp and calls buildServer
// for every request, so nothing about a request is kept in module scope.
const handler = createMcpHandler(buildServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("learn-mcp-step-02: the MCP endpoint is at /mcp", {
      status: 404,
    });
  },
} satisfies ExportedHandler<Env>;
