// A recoverable error: the text tells the model what to do next.
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}
