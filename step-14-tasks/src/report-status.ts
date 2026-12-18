import type { Db } from "./db";
import type { ReportSummary } from "./sales-report";

// How a sales report is going (step 13), for get_report_status. The reports
// table in Neon is the record: it says which step the run has reached, and it
// is still there after Cloudflare forgets a finished run (3 days on Workers
// Free). Cloudflare is asked only whether a run that should be working is
// still alive (src/report-tools.ts).

export type ReportStatusName = "building" | "awaiting_approval" | "published" | "refused" | "expired" | "failed";

export type ReportRow = {
  report_id: string;
  year: number;
  status: ReportStatusName;
  mine: boolean;
  pages_done: number;
  pages_total: number | null;
  summary: ReportSummary | null;
  reason: string | null;
  created_at: Date;
  updated_at: Date;
};

// One report this user may see: the one with this ID, or, with no ID, the
// latest one they started. Before it is published a report is for the person
// who started it and the company's admins (who approve it); once published, it
// is for everyone in the company. Anything else, including another company's
// report, gives the same null as an ID that doesn't exist.
export async function findReport(db: Db, orgId: string, userId: string, admin: boolean, reportId: string | null): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(
    `SELECT report_id, year, status, started_by = $2 AS mine, pages_done, pages_total, summary, reason, created_at, updated_at
       FROM reports
      WHERE org_id = $1
        AND CASE WHEN $3::uuid IS NULL THEN started_by = $2
                 ELSE report_id = $3 AND (started_by = $2 OR status = 'published' OR $4::boolean) END
      ORDER BY created_at DESC
      LIMIT 1`,
    [orgId, userId, reportId, admin],
  );
  return rows[0] ?? null;
}

// What Cloudflare says about the run behind a report that is still building.
//   alive    queued, running or waiting: leave it to work
//   broken   it errored or was stopped, so the report will never be finished
//   missing  there is no such run: the report was recorded but never started
//   unknown  Cloudflare couldn't be asked just now
export type RunState = "alive" | "broken" | "missing" | "unknown";

// How many orders to show by name in the short summary. The whole report
// (top 10 and every month) stays in Neon, and the model's context stays small.
const SHORT_TOP = 3;

export type ReportStatus = {
  run_id: string;
  year: number;
  status: ReportStatusName;
  current_step: string;
  pages_done: number;
  pages_total: number | null;
  error: string | null;
  started_by_you: boolean;
  started_at: string;
  updated_at: string;
  summary: {
    totals: ReportSummary["totals"];
    best_month: { month: string; revenue: string } | null;
    top_products: { product: string; revenue: string; share_percent: number }[];
    top_customers: { customer: string; revenue: string; share_percent: number }[];
  } | null;
};

export const RUN_REASONS = {
  broken: "The report couldn't be built, even after several tries. Nothing was published. Start it again later.",
  ended: "This report's background run has ended, so it can no longer be approved or published. Start the report again to build a fresh one.",
  missing: "The report was recorded but its background run never started. Start the report again for the same year: it carries on with this one.",
} as const;

// The step the run is at, read from the row: the Workflow records its pages as
// it goes (src/report-workflow.ts), and its status when it ends.
function stepOf(row: ReportRow, run: RunState): string {
  if (row.status === "building") {
    if (run === "missing") return "Not started";
    if (row.pages_total === null) return "Checking the year's orders";
    if (row.pages_done < row.pages_total) return `Reading orders: page ${row.pages_done + 1} of ${row.pages_total}`;
    return "Adding up the totals and saving the report";
  }
  if (row.status === "awaiting_approval") return "Waiting for an admin of your company to approve it";
  if (row.status === "published") return "Published";
  return "Stopped";
}

export function statusOf(row: ReportRow, run: RunState): ReportStatus {
  // A run that died while the row still says "building" is reported as failed.
  // This tool only reads, so the row is put right by the next start.
  const failedRun = row.status === "building" && run === "broken";
  const status = failedRun ? "failed" : row.status;
  const error = failedRun ? RUN_REASONS.broken : row.status === "building" && run === "missing" ? RUN_REASONS.missing : row.reason;
  const s = row.summary;
  const best = s ? [...s.by_month].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0] : undefined;
  return {
    run_id: row.report_id,
    year: row.year,
    status,
    current_step: failedRun ? "Stopped" : stepOf(row, run),
    pages_done: row.pages_done,
    pages_total: row.pages_total,
    error,
    started_by_you: row.mine,
    started_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    summary: s
      ? {
          totals: s.totals,
          best_month: best && Number(best.revenue) > 0 ? { month: best.month, revenue: best.revenue } : null,
          top_products: s.top_products.slice(0, SHORT_TOP).map((p) => ({ product: p.product, revenue: p.revenue, share_percent: p.share_percent })),
          top_customers: s.top_customers.slice(0, SHORT_TOP).map((c) => ({ customer: c.customer, revenue: c.revenue, share_percent: c.share_percent })),
        }
      : null,
  };
}

// The same in words, with what to do next.
export function describeReport(r: ReportStatus): string {
  const head = `Sales report ${r.run_id} for ${r.year}`;
  const lines: string[] = [];
  switch (r.status) {
    case "building":
      lines.push(
        r.error
          ? `${head} hasn't started. ${r.error}`
          : `${head} is still being built: ${r.current_step}. It isn't ready yet, so don't give any figures from it. Check again in about 10 seconds.`,
      );
      break;
    case "awaiting_approval":
      lines.push(`${head} is ready, and waiting for an admin of your company to approve it with approve_report before it is published to the whole company.`);
      break;
    case "published":
      lines.push(`${head} is published.`);
      break;
    default:
      lines.push(`${head} was stopped (${r.status}). ${r.error ?? ""}`.trim());
  }
  if (r.summary) {
    const t = r.summary.totals;
    lines.push(`Totals: ${t.orders} orders, ${t.units} units, revenue ${t.revenue}, from ${t.customers} customers buying ${t.products} products.`);
    if (r.summary.best_month) lines.push(`Best month: ${r.summary.best_month.month} (${r.summary.best_month.revenue}).`);
    const list = (items: { name: string; revenue: string; share_percent: number }[]) =>
      items.map((i) => `${i.name} ${i.revenue} (${i.share_percent}%)`).join("; ");
    lines.push(`Top products: ${list(r.summary.top_products.map((p) => ({ name: p.product, ...p })))}.`);
    lines.push(`Top customers: ${list(r.summary.top_customers.map((c) => ({ name: c.customer, ...c })))}.`);
  }
  return lines.join("\n");
}
