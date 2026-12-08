// Vite's "?raw" imports: a source file's text as a string. test/router.test.ts
// reads the tool modules this way to check that none of them knows about the
// tiers. (The Workers runtime has no file system to read them from.)
declare module "*?raw" {
  const text: string;
  export default text;
}
