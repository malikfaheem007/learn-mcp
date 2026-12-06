# Step 04 notes

Live MCP URL: https://learn-mcp-step-04.mcp-bootcamp-4821.workers.dev/mcp

Defence video: https://drive.google.com/file/d/1Zl47q8pQLHNroR7XY1y_ygesg-iYy2Uq/view?usp=drivesdk

## What it is

The step 03 notes server, now behind sign-in. Better Auth runs inside the same Worker as the OAuth server, with its data (users, sessions, companies, members, OAuth clients and tokens) in a D1 database, `learn-mcp-step-04-auth`. Notes stay in their own Workers KV namespace, bound as `NOTES`.

- **Sign-in:** email and password on the server's own `/sign-in` page, then an `/consent` page where the person allows the app. Claude and ChatGPT both register through Client ID Metadata Documents (CIMD), so no client secret is set up by hand.
- **Companies (tenants):** creating an account also creates a personal company, with the new user as its `admin`. The company is fixed in the token at consent.
- **Per-user notes:** every note key starts with `org:<orgId>:user:<userId>:note:`, built from the verified token, so a user only ever sees their own notes in their own company. No tool takes a company or user ID as input.
- **Role check on every request:** the role is read from the `member` table on each call, not trusted from the token, so a removal or demotion takes effect on the next call.

| Tool | Who may use it | Annotations |
| --- | --- | --- |
| `list_notes` | Any signed-in user, own notes only | read-only |
| `get_note` | Any signed-in user, own notes only | read-only |
| `create_note` | Any signed-in user | not read-only |
| `delete_note` | Any signed-in user, own notes only | destructive, idempotent |
| `list_company_members` | Company `admin` or `owner` only; a `member` gets a clear "Not allowed (403)" error | read-only |

The `note://{id}` resource and the `summarize_notes` prompt from step 03 are still there, scoped to the signed-in user.

## Run locally

```bash
npm install
cp .dev.vars.example .dev.vars   # then put a long random BETTER_AUTH_SECRET in it
npx wrangler d1 migrations apply learn-mcp-step-04-auth --local
npm run dev                      # serves http://localhost:8787/mcp
```

## Test

```bash
npm run typecheck  # wrangler types && tsc
npm test           # Vitest inside the Workers runtime
```

23 tests pass, in three files:

- `test/auth.test.ts`: 401 with a pointer to the sign-in metadata without a token or with a token the server didn't issue, the discovery documents, the role read from the membership table on every request, a token for a company the user isn't in is refused, one user can't list, read or delete another user's note, notes stay apart across companies, and `list_company_members` works for an admin and returns a 403-style error for a member
- `test/notes.test.ts`: the four notes tools plus the admin tool, their annotations, create/list/read/delete through separate requests, recoverable errors, invalid input, the tag filter, and 20 concurrent `create_note` calls
- `test/resources-and-prompts.test.ts`: the `note://{id}` resource and the `summarize_notes` prompt still work

## Deploy

```bash
npx wrangler d1 migrations apply learn-mcp-step-04-auth --remote
npm run deploy
npx wrangler secret put BETTER_AUTH_SECRET   # a different value from .dev.vars
```

## Results (6 December 2026, live server)

| Where | What I did | What happened |
| --- | --- | --- |
| claude.ai (connector "my-step-04") | Connected, created an account, allowed access | Connected; Claude registered with CIMD and received its tokens |
| claude.ai | "Save a note titled "Karachi Foods order" saying they want 20 cartons next week. Then list my notes." | "Used my-step-04": the note was saved and listed as my only note (`claude.png`) |
| ChatGPT (plugin "my-step-04") | Connected and signed in with the same account, then "List my notes." | The same "Karachi Foods order" note, created in Claude, came back from my server (`chatgpt.png`) |
| ChatGPT | "Show me the full Karachi Foods order note from My Step 04." | The full text, "They want 20 cartons next week." |

## Troubleshooting

- **The sign-in page showed "Your name" in sign-in mode.** The CSS rule `label { display: block; }` overrode the `hidden` attribute, so it wasn't clear whether the page was in sign-in or create-account mode. Fixed with `[hidden] { display: none; }` in `src/pages.ts`.
- **Pressing a button seemed to do nothing.** When the network dropped a request, `fetch` threw and the page showed nothing. The page now shows "Could not reach the server" instead.
- **Edge kept failing with `ERR_CONNECTION_RESET` and `ERR_QUIC_PROTOCOL_ERROR`** while PowerShell and curl on the same computer reached the server fine. The Worker logs (`npx wrangler tail`) showed the requests arriving and answered `Ok`, so the answers were being lost on the way back. Turning off QUIC in `edge://flags/#enable-quic` was not enough on its own; connecting over my phone's hotspot worked. After connecting, the chat apps talk to the server directly, so my normal Wi-Fi was fine for the tests.
- **"You already have a connector with this URL".** An older connector for the same URL already existed in Claude, under another name. I removed it and added it again as "my-step-04".
- **The live database was empty.** Accounts from local testing don't exist on the deployed server, so I created a new account on the live sign-in page.

## Reflection

- **What I learned:** how to connect my own MCP server to Claude and ChatGPT as a connector, with sign-in.
- **What was hard and how I got past it:** signing in. The sign-in page kept failing on my Wi-Fi; it worked over my phone's hotspot, and I removed an old connector with the same URL before adding mine again.
- **What I will learn next:** step 5.
