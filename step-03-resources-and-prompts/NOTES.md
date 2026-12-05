# Step 03 notes

Live MCP URL: https://learn-mcp-step-03.mcp-bootcamp-4821.workers.dev/mcp

## What it is

The step 02 notes server, now offering the same notes through all three MCP primitives. Notes are stored in their own Workers KV namespace, `learn-mcp-step-03-notes` (bound as `NOTES`), so step 02's notes stay separate.

| Primitive | Who picks it | In this server |
| --- | --- | --- |
| Tool | The **model** decides when to call it | `list_notes` (now with an optional `tag` filter), `get_note`, `create_note` (now with optional `tags`, up to 5), `delete_note` |
| Resource | The **app or user** decides which to attach | Each note at `note://{id}`, from one resource template. `resources/list` lists up to 100 newest notes (name = the note's title); `resources/read` returns the title, date, tags and text as markdown |
| Prompt | The **user** picks it, for example from a slash menu | `summarize_notes`, with an optional `tag` argument |

## Telling clients when the list changes

`create_note` and `delete_note` call `handler.notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to every client holding an open `subscriptions/listen` stream that asked for `resourcesListChanged`.

Why it only reaches some clients: the handler's notify controls publish onto an **in-memory** event bus inside one copy of the Worker. Only a `subscriptions/listen` stream open on that same copy is listening to that bus. A client whose stream is held by another copy, or a client with no stream open (most chat clients today), gets nothing. That is fine for this step: the notification is only a hint to refresh, the notes themselves are always read from KV, and a client that misses it still sees the right list the next time it calls `resources/list`. Reaching every copy would need a shared bus (for example a Durable Object, step 11).

### Watching the notification arrive

Run `npm run dev`, then in a second terminal (Git Bash) hold a listen stream open:

```bash
M='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}'

curl -N -X POST http://localhost:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: subscriptions/listen' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"subscriptions/listen\",\"params\":{$M,\"notifications\":{\"resourcesListChanged\":true}}}"
```

While it is open, create a note from a third terminal (set `M` there too):

```bash
curl -X POST http://localhost:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/call' -H 'Mcp-Name: create_note' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{$M,\"name\":\"create_note\",\"arguments\":{\"title\":\"Test\",\"body\":\"hello\"}}}"
```

The first terminal first shows `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed` as soon as the note is saved. I ran this locally on 5 December 2026 and saw both messages.

The 2026-07-28 protocol has no `initialize` handshake, so every request carries its protocol version, client info and capabilities in `_meta`, and the `Mcp-Method` (and for tool calls `Mcp-Name`) headers must match the body.

## Why MCP prompts are rarely used, and how a skill differs

Prompts are still in the MCP spec and not deprecated, but few servers use them, because:

- **Who picks it:** a person has to find the prompt in a menu and pick it. Many users never open that menu, and some clients don't show prompts at all.
- **When it loads:** only at that moment, as a message pasted into the chat. The model can't reach for it later when a task needs it.
- **Across clients:** support and presentation differ (slash menu, attach menu, or nothing).

A **skill served over MCP** (step 10) is a set of instructions the server publishes as a `skill://` resource. The **model** sees the skill's short description and loads the full instructions itself, only when the task needs them. Nobody has to remember a menu, and it works the same wherever the model can read resources, so it is the usual way to ship a reusable procedure today.

## Tool, resource or prompt? A review of every feature

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes` | Tool | The model decides when to look, and chooses a tag, limit and page |
| `get_note` | Tool | The model fetches a note by an ID it found itself. It overlaps with the `note://` resource, and I keep both on purpose: tools work in every client, resources don't yet |
| `create_note` | Tool | It changes data, and only tools may have side effects |
| `delete_note` | Tool (`destructiveHint`) | It changes data irreversibly, so the host asks the user first |
| `note://{id}` | Resource | Fixed data at an address that a person chooses to attach to the chat |
| `summarize_notes` | Prompt | A task a person starts on purpose, with an optional argument |

Suggestions: nothing needs to move now. In step 10, `summarize_notes` is a good candidate to become a skill, so the model can use the summary procedure without a person picking it. When sign-in arrives (step 4), every resource read must check that the note belongs to the caller, the same as `get_note`.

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

14 tests pass, in two files:

- `test/notes.test.ts`: the four tools, their annotations, create/list/read/delete through separate requests, recoverable errors, invalid input, the tag filter, a badly formed tag, and 20 concurrent `create_note` calls
- `test/resources-and-prompts.test.ts`: the `note://{id}` template is offered, a new note is listed and read back as a resource, a deleted note leaves the list, a missing note gives an error, and `summarize_notes` is listed with an optional `tag` and builds a message that points at `list_notes` and `get_note`

## Deploy

```bash
npx wrangler kv namespace create learn-mcp-step-03-notes   # once; put the ID in wrangler.jsonc
npm run deploy
```

## Results (5 December 2026, live server)

| Where | What I did | What happened |
| --- | --- | --- |
| Claude (claude.ai, connector "My Step 03") | "Save a note … Tag it karachi." and "… Tag it lahore." | `create_note` ran twice and saved both notes with their tags (`claude.png`) |
| Claude | Looked for the notes (resources) and "Summarize my notes" (prompt) in the **+** menu, the connector list and the **/** menu | Not shown anywhere. claude.ai only uses this server's tools today |
| MCP Inspector v2.18 (Resources tab) | Listed resources and read one | URIs (2): both notes by title. Templates (1): "Account note" (`note://{id}`). Reading the Karachi Foods note returned the markdown with "Tags: karachi", type `text/markdown` (`inspector-resource.png`) |
| MCP Inspector (Prompts tab) | `summarize_notes` with tag `karachi`, Get Prompt | One user message: summarize the notes tagged "karachi", use `list_notes` with that tag, then `get_note` or attached `note://` resources (`inspector-prompt.png`) |
| ChatGPT (plugin "My Step 03") | "list my notes tagged karachi" | `list_notes` with the tag filter returned only Karachi Foods (`chatgpt.png`) |
| ChatGPT | Looked in the **+** menu and the **/** menu | "My Step 03" appears only as a plugin; no notes and no "Summarize my notes". ChatGPT also uses only the tools today |

So the tools work in both chat apps, and the resources and the prompt work, but today only the MCP Inspector shows them. This is why `get_note` stays as a tool beside the `note://` resource.

Small thing I noticed: in the resource text, "Saved" and "Tags" show on one line when rendered as markdown, because there is no blank line between them. It is only cosmetic.

## Troubleshooting

- **Inspector said "Failed to fetch".** The Inspector I started earlier had stopped. Starting it again (`npx -y @modelcontextprotocol/inspector`) and opening the new link it printed fixed it. The link contains a token, so I cropped the address bar out of the screenshots.
- **Port 8787 was already in use** on my computer when testing locally, so I ran the local server on port 8788 instead.
- **The curl calls were rejected at first.** With the 2026-07-28 protocol every request needs the `_meta` keys (protocol version, client info, capabilities) and the `Mcp-Method` header (plus `Mcp-Name` for a tool call). After adding them, both worked.
- **claude.ai and ChatGPT don't show resources or prompts.** Not a bug in my server: I tested them in the MCP Inspector instead.
- **Same tool names in Claude.** Other connectors with the same tool names (for example my Step 02 connector) were on, so I turned them off in that chat and kept only "My Step 03" on.

## Reflection

- **What I learned:** I learned how to connect an MCP server.
- **What was hard and how I got past it:** Adding the plugins and connecting the MCP server were all hard. I got through it by working together with Claude Code.
- **What I will learn next:** Step 04.
