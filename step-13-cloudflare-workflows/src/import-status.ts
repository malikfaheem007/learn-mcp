import type { Db } from "./db";

// How a bulk import is going (step 12), read from Neon, where the queue
// consumer records every row. Nothing is asked of the queue itself: a queue
// can't say which rows are done.

// The answer goes through the model's context, so it stays small however many
// rows failed: failures are grouped by reason, with a few row numbers each.
export const MAX_REASONS = 8;
export const MAX_ROW_NUMBERS = 10;

// An import that is still running but had no news for this long is stuck. All
// the tries of both queues together take under half an hour (cloudflare.config.ts).
export const STALLED_AFTER_SECONDS = 3_600;

export type ImportStatus = {
  import_id: string;
  //   in_progress  rows are still being saved
  //   finished     every row was saved or has failed
  //   refused      stopped: whoever started it lost the right to import
  //   failed       stopped: the rows couldn't be put on the queue
  status: "in_progress" | "finished" | "refused" | "failed";
  finished: boolean;
  started_at: string;
  total_rows: number;
  saved: number;
  failed: number;
  remaining: number;
  stopped_because: string | null;
  stalled: boolean;
  failures: { reason: string; rows: number; row_numbers: number[] }[];
  // Failed rows whose reason didn't fit in the list above.
  other_failed_rows: number;
};

// One import this user started: the one with this ID, or their latest. null if
// there is none. Someone else's import gives the same null as one that doesn't
// exist, so the answer never tells them apart.
export async function importStatus(db: Db, orgId: string, userId: string, importId: string | null): Promise<ImportStatus | null> {
  const { rows: imports } = await db.query<{ import_id: string; status: string; reason: string | null; total_rows: number; created_at: Date; idle: number }>(
    `SELECT import_id, status, reason, total_rows, created_at, extract(epoch FROM now() - updated_at)::int AS idle
       FROM imports
      WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3)
      ORDER BY updated_at DESC
      LIMIT 1`,
    [orgId, userId, importId],
  );
  const found = imports[0];
  if (!found) return null;

  // All the counts come from this one statement, so they always add up, even
  // while the consumer is saving more rows. Saved rows have no reason and so
  // make one group of their own.
  const { rows: groups } = await db.query<{ reason: string | null; rows: number; row_numbers: number[]; idle: number }>(
    `SELECT reason, count(*)::int AS rows,
            (array_agg(row_number ORDER BY row_number))[1:${MAX_ROW_NUMBERS}] AS row_numbers,
            extract(epoch FROM now() - max(created_at))::int AS idle
       FROM import_rows
      WHERE org_id = $1 AND import_id = $2
      GROUP BY outcome, reason
      ORDER BY count(*) DESC, min(row_number)`,
    [orgId, found.import_id],
  );
  const saved = groups.find((g) => g.reason === null)?.rows ?? 0;
  const bad = groups.flatMap((g) => (g.reason === null ? [] : [{ reason: g.reason, rows: g.rows, row_numbers: g.row_numbers }]));
  const count = (list: { rows: number }[]) => list.reduce((sum, g) => sum + g.rows, 0);
  const failed = count(bad);
  const remaining = found.total_rows - saved - failed;
  const finished = remaining <= 0;
  const status = finished ? "finished" : found.status === "running" ? "in_progress" : (found.status as "refused" | "failed");
  return {
    import_id: found.import_id,
    status,
    finished,
    started_at: found.created_at.toISOString(),
    total_rows: found.total_rows,
    saved,
    failed,
    remaining,
    stopped_because: finished ? null : found.reason,
    stalled: status === "in_progress" && Math.min(found.idle, ...groups.map((g) => g.idle)) > STALLED_AFTER_SECONDS,
    failures: bad.slice(0, MAX_REASONS),
    other_failed_rows: count(bad.slice(MAX_REASONS)),
  };
}

const orders = (n: number) => (n === 1 ? "1 order" : `${n} orders`);

// The same in words, for clients that show only text, with what to do next.
export function describeImport(s: ImportStatus): string {
  const counts = `${s.saved} of ${orders(s.total_rows)} saved, ${s.failed} failed, ${s.remaining} still to do`;
  const parts: string[] = [];
  if (s.status === "finished") parts.push(`Import ${s.import_id} is finished: ${s.saved} of ${orders(s.total_rows)} saved, ${s.failed} failed.`);
  else if (s.status !== "in_progress") {
    parts.push(
      `Import ${s.import_id} was stopped: ${counts}. ${s.stopped_because} The orders already saved stay saved. If an admin of the company sends exactly the same file again, the import continues where it stopped.`,
    );
  } else if (s.stalled) {
    parts.push(`Import ${s.import_id} seems stuck: ${counts}, and nothing has happened for over an hour. Send exactly the same file again: the import continues and saves no order twice.`);
  } else parts.push(`Import ${s.import_id} is still running: ${counts}. Check again in about 15 seconds.`);

  if (s.failed > 0) {
    const lines = s.failures.map((f) => {
      const more = f.rows - f.row_numbers.length;
      return `- ${f.rows} row(s): ${f.reason} Row ${f.row_numbers.join(", ")}${more > 0 ? ` and ${more} more` : ""}.`;
    });
    if (s.other_failed_rows > 0) lines.push(`- ${s.other_failed_rows} more row(s), for other reasons.`);
    parts.push(`Why rows failed (row numbers as in the spreadsheet, where the header is row 1):\n${lines.join("\n")}`);
    if (s.finished) {
      parts.push(
        s.saved > 0
          ? "To import the failed rows, fix them and send ONLY those rows, in a new file with the header. Sending the whole corrected file would save the other orders a second time."
          : "No order was saved, so the whole file can be sent again once it is fixed.",
      );
    }
  }
  return parts.join("\n\n");
}
