import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

// Builds a fresh MCP server for one request. The handler below calls this on
// every request, so no request can see another request's state.
function buildServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greets a person by name. Use this when the user asks to say hello to someone or to greet them.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ayesha\"."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time. Pass an IANA timezone such as \"Asia/Karachi\" to get local time; without one, the time is in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .max(64)
          .optional()
          .describe("An IANA timezone name, for example \"Asia/Karachi\" or \"Europe/London\". Defaults to UTC."),
      }),
      outputSchema: z.object({ timezone: z.string(), time: z.string(), iso: z.string() }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();
      let time: string;
      try {
        time = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // An unknown timezone is a mistake the model can fix, so say so clearly.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone. Try a name like "Asia/Karachi" or "UTC".`,
            },
          ],
        };
      }
      const output = { timezone: zone, time, iso: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${time} (${zone}).` }],
        structuredContent: output,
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
    return new Response("learn-mcp-step-01: the MCP endpoint is at /mcp", {
      status: 404,
    });
  },
} satisfies ExportedHandler<Env>;
