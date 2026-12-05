# Step 02 notes

Live MCP URL: https://learn-mcp-step-02.mcp-bootcamp-4821.workers.dev/mcp

## What it is

The step 01 server, rebuilt as a notes toolset for Stockroom's account notes. It is still stateless (a new `McpServer` per request), and the notes are stored in Cloudflare Workers KV, bound as `NOTES` (namespace `learn-mcp-step-02-notes`).

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists notes (ID, title, date), newest first. `limit` 1 to 50, plus a `cursor` for the next page | `readOnlyHint: true` |
| `get_note` | Returns one note in full by its ID | `readOnlyHint: true` |
| `create_note` | Saves a new note (title 1 to 100 characters, text 1 to 2,000) and returns its ID | `readOnlyHint: false` |
| `delete_note` | Permanently deletes one note by its ID | `destructiveHint: true` |

Every tool has a `title`, a description that says when to use it (and which tool to use instead), a Zod input schema with limits, an `outputSchema`, and returns `structuredContent` with a short text summary. Note IDs must be UUIDs.

Errors are recoverable: a missing note returns `isError: true` with "Call list_notes to see the IDs of the notes that exist", and invalid input (a bad ID, an empty title) returns a tool error instead of crashing.

## Why KV and not memory

Cloudflare runs many copies of the Worker and can start or stop them at any time. A note kept in a variable would exist only in the copy that created it and would vanish when that copy stops, so the next call (often answered by another copy) would not find it. Every copy reads the same KV namespace. KV is eventually consistent (a change can take up to a minute to reach other regions), which is fine for notes.

## Bad design vs good design

`src/bad-design-example.ts` holds a deliberately bad tool, `do_stuff` (vague name, no description, `action` as any string, `data` as anything, no annotations, a bare "ok"). It is never registered on the server. `TOOL-DESIGN.md` compares it with `delete_note`.

## Run locally

```bash
npm install
npm run dev        # serves http://localhost:8787/mcp
```

## Test

```bash
npm run typecheck  # wrangler types && tsc
npm test           # Vitest inside the Workers runtime
```

The tests (`test/notes.test.ts`, 6 passing) check that:

- the server lists exactly the four notes tools
- the read tools are read-only and `delete_note` is destructive
- a note can be created, listed, read and deleted, each through a separate request
- a missing note gives a recoverable error that mentions `list_notes`
- invalid input gives a tool error, not a crash
- 20 concurrent `create_note` calls each get back their own title

## Deploy

```bash
npx wrangler kv namespace create learn-mcp-step-02-notes   # once; put the ID in wrangler.jsonc
npm run deploy
```

## Results (5 December 2026)

I tested tool selection with prompts that don't name any tool:

| Prompt | Claude | ChatGPT |
| --- | --- | --- |
| Save a note: I called Ali at Karachi Foods, he wants a price list on Friday. | `create_note` | (saved in Claude) |
| Add another note / Save a note: Lahore Traders asked for 50 cartons of tea next week. | `create_note` | `create_note` |
| What notes do I have? | `list_notes` | `list_notes` |
| Show me the full Karachi Foods note. | `get_note` | `get_note` |
| Delete the Lahore Traders note. | `delete_note` | `delete_note` |

- Claude (claude.ai custom connector "My Step 02"): picked the right tool every time. The connector page listed `get_note` and `list_notes` as read-only tools and `create_note` and `delete_note` as write/delete tools, from the annotations. See `claude.png`.
- ChatGPT (custom MCP server "My Step 02"): picked the right tool every time, and asked for permission before `delete_note` ("Allow ChatGPT to use My Step 02? Permanently deletes an account note"), because of `destructiveHint`. It did not ask before the read tools. See `chatgpt.png`.
- No tool needed a new name or description.

## Troubleshooting I hit

- Other connectors with notes tools of the same names were turned on in the same Claude account, so I turned them off for the test chat, leaving only "My Step 02".
- The claude.ai "Add custom connector" form now asks only for the server URL first; the name comes on the next screen.
- ChatGPT's custom MCP server form defaults to OAuth; this server needs no authentication.

## Reflection

- What I learned: Making notes tools and saving the notes in KV.
- What was hard: Setting up the plugins (connectors) was hard. I worked on it with an AI agent and it became easy.
- What I will learn next: Step 03.
