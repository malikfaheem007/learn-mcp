import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

// What the host sends a widget: the arguments the model passed to the tool,
// and the tool's result (the same result the model sees).
export type ToolInput = Parameters<NonNullable<App["ontoolinput"]>>[0];
export type ToolResult = Parameters<NonNullable<App["ontoolresult"]>>[0];

export interface StockroomApp {
  app: App | null;
  // False until the host has answered the widget's handshake.
  connected: boolean;
  // Set if the widget couldn't connect to the host at all.
  error: Error | null;
  // The tool's arguments, as soon as the model has chosen them.
  input: Record<string, unknown> | null;
  // The tool's result: null while the tool is still running.
  result: ToolResult | null;
}

// Every Stockroom widget starts the same way: connect to the host with the
// standard MCP Apps App class (no Claude- or ChatGPT-only API), listen for the
// tool's input and result, and take the host's colours and fonts so the widget
// looks at home in light and dark mode.
export function useStockroomApp(name: string): StockroomApp {
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe's height follows the content, so the chat shows the whole
    // widget without an inner scroll bar.
    autoResize: true,
    // Handlers are set before the widget connects, so the first result is
    // never missed.
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setInput(params.arguments ?? null);
      created.ontoolresult = (params) => setResult(params);
    },
  });

  // The host's CSS variables (colours, fonts, radii) and its light or dark
  // theme, now and whenever the user changes them.
  useHostStyles(app, app?.getHostContext());

  return { app, connected: isConnected, error, input, result };
}

// The text of a result's first text block: what an error result says.
export function resultText(result: ToolResult): string {
  const block = result.content?.find((c) => c.type === "text");
  return block && "text" in block ? block.text : "";
}
