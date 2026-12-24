import { describe, expect, it } from "vitest";
import { forTenant } from "../src/db";
import { describeImport, importStatus, MAX_REASONS, MAX_ROW_NUMBERS, type ImportStatus } from "../src/import-status";
import { callTool, connectAs, newIdentity, textOf, type Identity } from "./helpers";
import { withOwner } from "./owner-db";

// get_import_status (src/import-tools.ts): the numbers, the words, whose
// imports it shows, and how small it stays. The imports are written straight
// into the tables here; test/import-consumer.test.ts checks that the consumer
// writes them.

type Seed = { total: number; saved?: number; failed?: string[]; status?: string; reason?: string; minutesAgo?: number; rowsMinutesAgo?: number };

// Row numbers run on from 2: the saved rows first, then one per failure.
async function seedImport(who: Identity, { total, saved = 0, failed = [], status = "running", reason, minutesAgo = 0, rowsMinutesAgo = 0 }: Seed): Promise<string> {
  const importId = crypto.randomUUID();
  await withOwner(async (db) => {
    await db.query(
      `INSERT INTO imports (org_id, import_id, started_by, status, reason, file_sha256, total_rows, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, repeat('e', 64), $6, now() - make_interval(mins => $7), now() - make_interval(mins => $7))`,
      [who.orgId, importId, who.userId, status, reason ?? null, total, minutesAgo],
    );
    await db.query(
      `INSERT INTO import_rows (org_id, import_id, row_number, outcome, reason, created_at)
       SELECT $1, $2, n + 1, CASE WHEN n <= $3 THEN 'saved' ELSE 'failed' END, ($4::text[])[n - $3], now() - make_interval(mins => $6)
         FROM generate_series(1, $5::int) AS n`,
      [who.orgId, importId, saved, failed, saved + failed.length, rowsMinutesAgo],
    );
  });
  return importId;
}
const ask = async (who: Identity, args: Record<string, unknown> = {}) => {
  const result = await callTool(who, "get_import_status", args);
  return { result, text: textOf(result), status: result.structuredContent as ImportStatus | undefined };
};

describe("get_import_status", () => {
  it("is listed as read-only, and takes only an import ID", async () => {
    const { tools } = await (await connectAs(newIdentity("member"))).listTools();
    const tool = tools.find((t) => t.name === "get_import_status")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(["import_id"]);
    expect((await ask(newIdentity(), { import_id: "not-an-id" })).result.isError).toBe(true);
  });

  it("shows a running import: what is saved, failed and still to do", async () => {
    const me = newIdentity("admin");
    const import_id = await seedImport(me, { total: 10, saved: 4, failed: ["Reason one.", "Reason two.", "Reason one."] });
    const { status, text } = await ask(me, { import_id });
    expect(status).toEqual({
      import_id,
      status: "in_progress",
      finished: false,
      started_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/),
      total_rows: 10,
      saved: 4,
      failed: 3,
      remaining: 3,
      stopped_because: null,
      stalled: false,
      failures: [
        { reason: "Reason one.", rows: 2, row_numbers: [6, 8] },
        { reason: "Reason two.", rows: 1, row_numbers: [7] },
      ],
      other_failed_rows: 0,
    });
    expect(text).toContain("still running: 4 of 10 orders saved, 3 failed, 3 still to do");
    expect(text).not.toContain("ONLY those rows");
  });

  it("says nothing is done yet right after the start", async () => {
    const me = newIdentity("admin");
    await seedImport(me, { total: 1 });
    expect((await ask(me)).status).toMatchObject({ status: "in_progress", saved: 0, failed: 0, remaining: 1, failures: [] });
  });

  it("says when it is finished, and to send only the failed rows again", async () => {
    const me = newIdentity("admin");
    await seedImport(me, { total: 3, saved: 2, failed: ["Reason one."] });
    const { status, text } = await ask(me);
    expect(status).toMatchObject({ status: "finished", finished: true, saved: 2, failed: 1, remaining: 0 });
    expect(text).toContain("send ONLY those rows");
  });

  it("lets the whole file be sent again when nothing in it was saved", async () => {
    const me = newIdentity("admin");
    await seedImport(me, { total: 1, failed: ["Reason one."] });
    const { text } = await ask(me);
    expect(text).toContain("the whole file can be sent again");
    expect(text).not.toContain("ONLY");
  });

  it("stays small when a thousand rows fail for many reasons", async () => {
    const me = newIdentity("admin");
    // Reason 0 is the most common. Each is as long as a reason can be.
    const reasons = Array.from({ length: 1000 }, (_, i) => `Reason ${i % 40 < 20 ? 0 : i % 40}.`.padEnd(300, "x"));
    await seedImport(me, { total: 1000, failed: reasons });
    const { status, text, result } = await ask(me);
    expect(status!.failures).toHaveLength(MAX_REASONS);
    expect(status!.failures[0]).toMatchObject({ rows: 500 });
    for (const f of status!.failures) expect(f.row_numbers.length).toBeLessThanOrEqual(MAX_ROW_NUMBERS);
    expect(status!.failures.reduce((n, f) => n + f.rows, 0) + status!.other_failed_rows).toBe(1000);
    expect(text).toContain("and 490 more");
    expect(text).toContain("for other reasons");
    expect(JSON.stringify(result).length).toBeLessThan(8_000);
  });

  it("says why a stopped import stopped, and that the same file continues it", async () => {
    const me = newIdentity("member");
    // Started as an admin, and demoted since: they may still see why.
    await seedImport(me, { total: 5, saved: 2, status: "refused", reason: "No longer an admin." });
    const { status, text } = await ask(me);
    expect(status).toMatchObject({ status: "refused", finished: false, stopped_because: "No longer an admin.", saved: 2, remaining: 3, stalled: false });
    expect(text).toContain("was stopped");
    expect(text).toContain("exactly the same file again");
  });

  it("says an import is stuck only after an hour without any news", async () => {
    const stuck = newIdentity("admin");
    await seedImport(stuck, { total: 5, saved: 2, minutesAgo: 90, rowsMinutesAgo: 61 });
    const { status, text } = await ask(stuck);
    expect(status).toMatchObject({ status: "in_progress", stalled: true });
    expect(text).toContain("seems stuck");
    // Started long ago, but a row was saved a minute ago.
    const slow = newIdentity("admin");
    await seedImport(slow, { total: 5, saved: 2, minutesAgo: 90, rowsMinutesAgo: 1 });
    expect((await ask(slow)).status).toMatchObject({ status: "in_progress", stalled: false });
    // A finished one is never stuck.
    const done = newIdentity("admin");
    await seedImport(done, { total: 2, saved: 2, minutesAgo: 90, rowsMinutesAgo: 80 });
    expect((await ask(done)).status).toMatchObject({ status: "finished", stalled: false });
  });

  it("shows the latest import without an ID, and an older one with its ID", async () => {
    const me = newIdentity("admin");
    const older = await seedImport(me, { total: 1, minutesAgo: 30 });
    const latest = await seedImport(me, { total: 2, minutesAgo: 1 });
    expect((await ask(me)).status?.import_id).toBe(latest);
    expect((await ask(me, { import_id: older })).status?.import_id).toBe(older);
  });

  it("says so when there are no imports", async () => {
    const { result, text } = await ask(newIdentity("admin"));
    expect(result.isError).toBe(true);
    expect(text).toContain("haven't started any imports");
  });
});

describe("only the signed-in user's own imports", () => {
  it("hides a colleague's and another company's, exactly as an ID that doesn't exist", async () => {
    const sara = newIdentity("admin");
    const import_id = await seedImport(sara, { total: 3, saved: 1 });
    const nobodys = async (who: Identity) => (await ask(who, { import_id: crypto.randomUUID() })).result;
    for (const who of [newIdentity("admin", sara.orgId), newIdentity("admin"), { ...newIdentity("admin"), userId: sara.userId }]) {
      const { result } = await ask(who, { import_id });
      expect(result.isError).toBe(true);
      expect(result).toEqual(await nobodys(who));
      expect((await ask(who)).text).toContain("haven't started any imports");
    }
    expect((await ask(sara, { import_id })).status).toMatchObject({ import_id, saved: 1 });
  });
});

describe("the numbers while the consumer is working", () => {
  it("come from one statement, so they always add up to the total", async () => {
    const me = newIdentity("admin");
    const importId = await seedImport(me, { total: 4, saved: 1, failed: ["Reason one."] });
    const s = (await forTenant(me, (db) => importStatus(db, me.orgId, me.userId, importId)))!;
    expect(s.saved + s.failed + s.remaining).toBe(s.total_rows);
    expect(describeImport(s)).toContain("1 of 4 orders saved, 1 failed, 2 still to do");
  });
});
