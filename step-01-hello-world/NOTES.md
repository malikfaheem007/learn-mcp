# Step 01 notes

Live MCP URL: https://learn-mcp-step-01.mcp-bootcamp-4821.workers.dev/mcp

## What it is

A stateless remote MCP server on Cloudflare Workers with two tools:

- `greet`: takes a `name` and returns "Hello, <name>! Welcome to Stockroom."
- `get_time`: takes an optional IANA `timezone` (UTC if left out) and returns the current time. An unknown timezone returns a tool error (`isError: true`).

`createMcpHandler` is created once at module level. Its factory builds a new `McpServer` on every request, so nothing about a request lives in module scope.

## Run locally

```bash
npm install
npm run dev        # serves http://localhost:8787/mcp
```

Then open the MCP Inspector (`npx @modelcontextprotocol/inspector`), add a Streamable HTTP server with that URL, and call both tools.

## Test

```bash
npm run typecheck  # wrangler types && tsc
npm test           # Vitest inside the Workers runtime
```

The tests check that:

- the server lists exactly `greet` and `get_time`
- 20 concurrent `greet` calls each get back their own name
- an unknown timezone gives `isError: true`

Why the factory matters: if one `McpServer` were created at module level, every request handled by that Worker would share it. Concurrent requests could then mix up each other's state or replies, which is what the 20-call test is there to catch.

## Deploy

```bash
npx wrangler login
npm run deploy     # the first deploy asks you to register a workers.dev subdomain
```

## Results (2 December 2026)

- MCP Inspector (local): `greet` and `get_time` both returned correct results.
- Claude (claude.ai custom connector "My Step 01"): called `greet` and `get_time`. See `claude.png`.
- ChatGPT (custom MCP server "My Step 01"): called `greet` and `get_time`. See `chatgpt.png`.

## Troubleshooting I hit

- Tests crashed `workerd` on Windows: updating the Microsoft Visual C++ Redistributable (x64, v14) fixed it.
- The first `wrangler login` failed with a CSRF error: running it again worked.
- The deploy asked for a workers.dev subdomain: a name with a trailing "." is rejected, so type it without one.

## Reflection

- What I learned: I learned everything I did in this step, learning as I went while doing the work.
- What was hard: All of the work was hard, and I got past it with help from Claude Code.
- What I will learn next: I will keep working on this and learn the rest with Claude Code's help.
