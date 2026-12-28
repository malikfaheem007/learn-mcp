import { describe, expect, it } from "vitest";
import security from "../SECURITY.md?raw";

// SECURITY.md is the server's risk register: section 6 ranks the risks, and
// section 7 says how each is fixed and which test proves it. This test keeps
// the two honest: a new risk can't be added without a row in section 7, a
// row can't point to a test file that doesn't exist, and a test file can't
// be renamed or deleted while SECURITY.md still names it.

// Every test file, keyed as SECURITY.md names it ("test/scopes.test.ts").
// Vite's glob leaves out the file that calls it, so this one is added by hand.
const testFiles = new Set([
  ...Object.keys(import.meta.glob(["./**/*.test.ts"], { query: "?raw", import: "default", eager: true })).map((p) => p.replace(/^\.\//, "test/")),
  "test/security-register.test.ts",
]);

// The table rows of one numbered section ("## 6. ..."), as lists of cells.
function rowsOf(section: number): string[][] {
  const start = security.indexOf(`\n## ${section}. `);
  const end = security.indexOf("\n## ", start + 1);
  expect(start, `SECURITY.md has a section ${section}`).toBeGreaterThan(-1);
  return security
    .slice(start, end === -1 ? undefined : end)
    .split(/\r?\n/)
    .filter((line) => line.startsWith("| ") && !line.startsWith("| ---"))
    .slice(1) // the header row
    .map((line) => line.slice(2, -2).split(" | "));
}

const testsNamedIn = (text: string) => [...text.matchAll(/`(test\/[\w/.-]+\.test\.ts)`/g)].map((m) => m[1]!);

const risks = rowsOf(6).map(([rank, risk]) => ({ rank: Number(rank), title: risk!.match(/\*\*(.+?)\*\*/)?.[1] ?? risk! }));
const fixes = rowsOf(7).map(([risk, fix, proof]) => ({ risk: risk!, fix: fix!, proof: proof! }));

describe("SECURITY.md: every risk is fixed or accepted, and proved by a test", () => {
  it("reads the register", () => {
    expect(testFiles.size).toBeGreaterThan(40);
    expect(testFiles).toContain("test/tenancy/cross-tenant.test.ts");
    expect(risks.map((r) => r.rank)).toEqual(risks.map((_, i) => i + 1));
    expect(risks.length).toBeGreaterThanOrEqual(12);
  });

  it.each(risks)("risk $rank ($title) has a fix in section 7, proved by a test file that exists", ({ rank }) => {
    const rows = fixes.filter((f) => f.risk.startsWith(`${rank}. `));
    expect(rows.length, `no row for risk ${rank} in section 7`).toBeGreaterThan(0);
    const named = rows.flatMap((r) => testsNamedIn(r.proof));
    expect(named.length, `risk ${rank} names no test`).toBeGreaterThan(0);
    for (const file of named) expect(testFiles, `risk ${rank} names ${file}`).toContain(file);
  });

  it("names no test file anywhere that doesn't exist", () => {
    const missing = testsNamedIn(security).filter((file) => !testFiles.has(file));
    expect(missing).toEqual([]);
  });

  it("gives every row of section 7 a fix, and a proof or a reason there is none", () => {
    for (const row of fixes) {
      expect(row.fix.length, row.risk).toBeGreaterThan(20);
      expect(testsNamedIn(row.proof).length > 0 || row.risk.includes("What is left"), `${row.risk}: no test named`).toBe(true);
    }
  });
});
