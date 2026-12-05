// A deliberately BAD tool design, kept only for comparison with delete_note in
// index.ts. It is never registered on the server, so no client can call it.
// See TOOL-DESIGN.md for what is wrong with it.
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer): void {
  server.registerTool(
    "do_stuff", // vague name: no user would ever say "do stuff"
    {
      // no title, no description: the model has to guess what this does
      inputSchema: z.object({
        action: z.string(), // any string; should be separate tools
        data: z.any(), // anything at all, no limits, no description
      }),
      // no annotations: the host must assume it can delete things
    },
    async ({ action, data }) => {
      if (action === "remove") {
        // no check that the note exists, no ID format check
        await env.NOTES.delete(`note:${data}`);
      }
      // bare "ok": the model can't tell what happened, or whether anything did
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
