import type { Db } from "./db";
import { DATA_NOTE, dataText } from "./tool-result";
import { periodLabel, type Period, type ReportSummary } from "./sales-report";

// How a sales report is going (steps 13 and 14), for get_report_status and
// for tasks/get (src/report-tasks.ts). The reports
// table in Neon is the record: it says which step the run has reached, and it
// is still there after Cloudflare forgets a finished run (3 days on Workers
// Free). Cloudflare is asked only whether a run that should be working is
// still alive (src/report-tools.ts).

export type ReportStatusName =
  | "building"
  | "awaiting_confirmation"
  | "awaiting_approval"
  | "published"
  | "refused"
  | "expired"
  | "failed"
  | "cancelled";

export type ReportRow = {
  report_id: string;
  // A calendar year, or null for any other run of months (migration 0014).
  year: number | null;
  // The months covered, "YYYY-MM", whichever way the report was recorded.
  from_month: string;
  to_month: string;
  status: ReportStatusName;
  mine: boolean;
  pages_done: number;
  pages_total: number | null;
  // How many orders it covers, once a long report has asked for confirmation.
  orders_total: number | null;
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
//
// In every query that uses COLUMNS, $1 is the company and $2 the user.
const COLUMNS = `report_id, year, status, started_by = $2 AS mine,
  to_char(coalesce(period_start, make_date(year, 1, 1)), 'YYYY-MM') AS from_month,
  to_char(coalesce(period_end, make_date(year, 12, 1)), 'YYYY-MM') AS to_month,
  pages_done, pages_total, orders_total, summary, reason, created_at, updated_at`;

export async function findReport(db: Db, orgId: string, userId: string, admin: boolean, reportId: string | null): Promise<ReportRow | null> {
  const { rows } = await db.query<ReportRow>(
    `SELECT ${COLUMNS}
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

// The report behind a task (step 14). A task belongs to the person who started
// it: only they may read, answer or cancel it. (Admins and colleagues see the
// report through get_report_status, as in step 13.) Anything else, another
// company's task included, gives the same null as an unknown ID, and so does
// an ID that isn't a UUID, which can't be one of ours.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function findTaskReport(db: Db, orgId: string, userId: string, taskId: string): Promise<ReportRow | null> {
  if (!UUID.test(taskId)) return null;
  const { rows } = await db.query<ReportRow>(`SELECT ${COLUMNS} FROM reports WHERE org_id = $1 AND started_by = $2 AND report_id = $3`, [
    orgId,
    userId,
    taskId,
  ]);
  return rows[0] ?? null;
}

export const periodOf = (row: ReportRow): Period => ({ from: row.from_month, to: row.to_month });

// A report whose run should still be working: building, or waiting for its
// starter to confirm. Only for these is Cloudflare asked about the run.
export const isWorking = (row: { status: ReportStatusName }) => row.status === "building" || row.status === "awaiting_confirmation";

// What Cloudflare says about the run behind a report that is still working.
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
  year: number | null;
  period: Period;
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
  missing: "The report was recorded but its background run never started. Start the report again for the same months: it carries on with this one.",
} as const;

// The step the run is at, read from the row: the Workflow records its pages as
// it goes (src/report-workflow.ts), and its status when it ends.
function stepOf(row: ReportRow, run: RunState): string {
  if (row.status === "building") {
    if (run === "missing") return "Not started";
    if (row.pages_total === null) return "Counting the orders";
    if (row.pages_done < row.pages_total) return `Reading orders: page ${row.pages_done + 1} of ${row.pages_total}`;
    return "Adding up the totals and saving the report";
  }
  if (row.status === "awaiting_confirmation") return "Waiting for you to confirm the report's size";
  if (row.status === "awaiting_approval") return "Waiting for an admin of your company to approve it";
  if (row.status === "published") return "Published";
  return "Stopped";
}

export function statusOf(row: ReportRow, run: RunState): ReportStatus {
  // A run that died while the row says it is still working is reported as
  // failed. This only reads, so the row is put right by the next start.
  const failedRun = isWorking(row) && run === "broken";
  const status = failedRun ? "failed" : row.status;
  const error = failedRun ? RUN_REASONS.broken : isWorking(row) && run === "missing" ? RUN_REASONS.missing : row.reason;
  const s = row.summary;
  const best = s ? [...s.by_month].sort((a, b) => Number(b.revenue) - Number(a.revenue))[0] : undefined;
  return {
    run_id: row.report_id,
    year: row.year,
    period: periodOf(row),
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
  const head = `Sales report ${r.run_id} for ${periodLabel(r.period)}`;
  const lines: string[] = [];
  switch (r.status) {
    case "building":
      lines.push(
        r.error
          ? `${head} hasn't started. ${r.error}`
          : `${head} is still being built: ${r.current_step}. It isn't ready yet, so don't give any figures from it. Check again in about 10 seconds.`,
      );
      break;
    case "awaiting_confirmation":
      lines.push(
        `${head} is waiting for the person who started it to confirm its size before any orders are read. ` +
          "If they confirm, call generate_sales_report again with the same months and confirm_large: true; if their client shows a confirmation form, they can answer there instead.",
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
  if (r.summary) lines.push(...summaryLines(r.summary));
  return lines.join("\n");
}

// The short summary in words: totals, best month, top 3.
export function summaryLines(s: NonNullable<ReportStatus["summary"]>): string[] {
  const t = s.totals;
  const list = (items: { name: string; revenue: string; share_percent: number }[]) =>
    items.map((i) => `${dataText(i.name)} ${i.revenue} (${i.share_percent}%)`).join("; ");
  return [
    `Totals: ${t.orders} orders, ${t.units} units, revenue ${t.revenue}, from ${t.customers} customers buying ${t.products} products.`,
    ...(s.best_month ? [`Best month: ${s.best_month.month} (${s.best_month.revenue}).`] : []),
    `Top products: ${list(s.top_products.map((p) => ({ name: p.product, ...p })))}.`,
    `Top customers: ${list(s.top_customers.map((c) => ({ name: c.customer, ...c })))}.`,
    DATA_NOTE,
  ];
}
