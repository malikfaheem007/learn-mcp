import { resultText, type StockroomApp } from "./useStockroomApp";

// What every widget shows before it has data to draw: connecting, waiting for
// the tool, or the tool's error. Returns null once there is a good result.
export function Status({ state, waiting }: { state: StockroomApp; waiting: string }) {
  if (state.error) {
    return <p className="sr-error">This screen couldn't connect to the chat app. The answer is in the text reply.</p>;
  }
  if (!state.connected || !state.result) {
    return <p className="sr-muted">{waiting}</p>;
  }
  if (state.result.isError) {
    // The server's recoverable error, written for the user (src/tool-result.ts).
    return <p className="sr-error">{resultText(state.result) || "Something went wrong."}</p>;
  }
  return null;
}
