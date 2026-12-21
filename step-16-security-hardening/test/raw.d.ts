// Vite's "?raw" imports: a source file's text as a string. test/router.test.ts
// reads the tool modules this way to check that none of them knows about the
// tiers. (The Workers runtime has no file system to read them from.)
declare module "*?raw" {
  const text: string;
  export default text;
}

// Vite's import.meta.glob, as test/user-state.test.ts uses it: every matching
// file's text, keyed by its path, read when the test is built.
interface ImportMeta {
  glob(pattern: string | string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
}
