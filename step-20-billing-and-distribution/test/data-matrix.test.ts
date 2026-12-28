import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CONNECTOR_ROLE } from "../scripts/set-connector-password";
import { forTenant } from "../src/db";
import { logFailure } from "../src/tool-result";
import { userStateOf } from "../src/user-state";
import { B_SETTINGS, LEAK, seedTwoCompanies } from "./fixtures";
import { addMember, callConfirmed, callTool, connectAs, newIdentity, type ToolResult } from "./helpers";
import { withOwner } from "./owner-db";

// The data matrix (book lesson 19.12): act as one company, A, against every
// table and every tool, and find nothing of another company's, B.
//
// B's rows reuse A's IDs (customer 1, product 1, order 1, even order number
// SO-1001), so a query that forgot the company would mix them up, and every
// one of B's names contains "Zebra", which A's data never does, so a leak
// shows up as that one word. Every check also has a positive control: A must
// see its OWN rows, because "nothing came back" is also what a broken query
// looks like.
//
// Row-level security is what's tested here, so the reads and writes below run
// as the connector role through forTenant, exactly as the Worker does.

const A = newIdentity("admin");
const B = newIdentity("admin");
const LONG = 120_000;
const B_MEMBER_EMAIL = `zebra-${crypto.randomUUID()}@example.com`;

// The tables the connector can reach, and the five it may write.
const READABLE = [
  "public.audit_log", "public.billing_accounts", "public.billing_checkout_sessions", "public.billing_events", "public.categories", "public.company_playbook", "public.company_settings", "public.customers", "public.event_outbox", "public.import_rows", "public.imports",
  "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.products", "public.reports",
  "staging.flat_sales",
];
// The connector may never delete from these (nor update import_rows), so
// they have their own write checks below.
const NO_DELETE_TABLES = ["public.audit_log", "public.billing_accounts", "public.billing_checkout_sessions", "public.billing_events", "public.company_settings", "public.company_playbook", "public.event_outbox", "public.imports", "public.import_rows", "public.reports"];
const WRITABLE = READABLE.filter((t) => t.startsWith("public.") && !NO_DELETE_TABLES.includes(t));
// The policy every company table must have, as Postgres prints it.
const RULE = "(org_id = current_setting('app.tenant_id'::text, true))";
// The one exception (0017_billing.sql, TENANCY.md): the Stripe webhook's
// lookup, a second policy on billing_checkout_sessions that only reads, and
// only the row whose session or subscription the transaction names.
const WEBHOOK_LOOKUP =
  "((session_id = current_setting('app.stripe_session'::text, true)) OR (stripe_subscription_id = current_setting('app.stripe_subscription'::text, true)))";

beforeAll(async () => {
  await seedTwoCompanies(A.orgId, B.orgId);
  await addMember(A, "Matrix A Admin", `a-${crypto.randomUUID()}@example.com`);
  await addMember(B, "Zebra Person", B_MEMBER_EMAIL);
});

// ------------------------------------------------------------ 1. policies

describe("matrix 1: every company table has the policy", () => {
  it("finds every table with an org_id column, and each has RLS enabled, forced, and one rule for reads and writes", async () => {
    const tables = await withOwner(
      async (db) =>
        (
          await db.query<{ t: string; enabled: boolean; forced: boolean; policies: { cmd: string; roles: string[]; qual: string; check: string }[] }>(
            `SELECT n.nspname || '.' || c.relname AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                    coalesce((SELECT json_agg(json_build_object('cmd', p.cmd, 'roles', p.roles, 'qual', p.qual, 'check', p.with_check))
                                FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname), '[]') AS policies
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
              WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'staging')
              ORDER BY 1`,
          )
        ).rows,
    );
    // A new table with an org_id column shows up here by itself, and fails
    // until it gets the same policy.
    expect(tables.map((t) => t.t)).toEqual([
      "public.audit_log", "public.billing_accounts", "public.billing_checkout_sessions", "public.billing_events",
      "public.categories", "public.company_playbook", "public.company_settings", "public.customers", "public.event_outbox", "public.import_rows", "public.imports",
      "public.order_items", "public.orders", "public.policy_documents", "public.policy_passages", "public.products", "public.reports", "public.tenants",
      "staging.flat_sales", "staging.order_lines_2nf", "staging.orders_2nf", "staging.products_2nf", "staging.sales_1nf",
    ]);
    for (const t of tables) {
      expect({ table: t.t, enabled: t.enabled, forced: t.forced }).toEqual({ table: t.t, enabled: true, forced: true });
      // One permissive policy, for every command and every role, whose
      // WITH CHECK is the same rule as its USING. billing_checkout_sessions
      // also has the webhook's read-only lookup, and nothing else.
      const expected: typeof t.policies = [{ cmd: "ALL", roles: ["public"], qual: RULE, check: RULE }];
      if (t.t === "public.billing_checkout_sessions") expected.push({ cmd: "SELECT", roles: ["public"], qual: WEBHOOK_LOOKUP, check: null as unknown as string });
      expect([...t.policies].sort((x, y) => x.cmd.localeCompare(y.cmd)), t.t).toEqual(expected);
    }
  });
});

// --------------------------------------------------------------- 2. reads

describe("matrix 2: reading every table as company A", () => {
  it.each(READABLE)("%s shows A's rows and none of B's, even with no WHERE clause", async (table) => {
    const [counts] = await forTenant(
      A,
      async (db) =>
        // No company filter on purpose: here only row-level security decides.
        (await db.query<{ own: number; others: number }>(
          `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`,
          [A.orgId],
        )).rows,
    );
    expect(counts?.others, `${table}: rows of another company`).toBe(0);
    expect(counts?.own, `${table}: A's own rows (positive control)`).toBeGreaterThan(0);
  });

  it.each(READABLE)("%s shows nothing at all when no company is set (fails closed)", async (table) => {
    // A connection that skipped forTenant: the connector, with no company.
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    // After end() the Workers socket reports that it closed; without a
    // listener that becomes an unhandled error (forTenant has the same one).
    client.on("error", () => undefined);
    await client.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      expect(rows[0]?.n).toBe(0);
      await client.query("ROLLBACK");
    } finally {
      await client.end();
    }
  });
});

// -------------------------------------------------------------- 3. writes

// Runs one statement as A in a write transaction, then always undoes it, so
// the matrix never changes the data other checks rely on.
class Undo extends Error {}
async function asAThenUndo(sql: string, params: unknown[]): Promise<{ rowCount: number | null; error: string | null }> {
  let rowCount: number | null = null;
  try {
    await forTenant(
      A,
      async (db) => {
        rowCount = (await db.query(sql, params)).rowCount;
        throw new Undo();
      },
      { write: true },
    );
  } catch (error) {
    if (!(error instanceof Undo)) return { rowCount: null, error: error instanceof Error ? error.message : String(error) };
  }
  return { rowCount, error: null };
}

const INSERT_AS_B: Record<string, string> = {
  "public.categories": "INSERT INTO categories (org_id, category_id, name) VALUES ($1, 900, 'Planted')",
  "public.products": "INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ($1, 900, 1, 'Planted', 1)",
  "public.customers": "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 900, 'Planted', 'p@planted.example', 'X')",
  "public.orders": "INSERT INTO orders (org_id, order_id, order_no, customer_id, order_date) VALUES ($1, 900, 'SO-9000', 1, '2026-01-01')",
  "public.order_items": "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 77, 1, 1)",
  "public.policy_documents": "INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'planted', 'Planted', 'x')",
  "public.policy_passages":
    "INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model) VALUES ($1, 'discounts', 900, 'Planted', array_fill(0.5::real, ARRAY[1024])::vector, 'planted')",
};

describe("matrix 3: writing every table as company A", () => {
  it.each(WRITABLE)("%s refuses a new row for company B (WITH CHECK)", async (table) => {
    const result = await asAThenUndo(INSERT_AS_B[table]!, [B.orgId]);
    expect(result.error ?? "no error: the row went in", `${table}: inserted a row for another company`).toContain("row-level security policy");
  });

  it.each(WRITABLE)("%s refuses to move A's rows to company B (WITH CHECK on update)", async (table) => {
    const result = await asAThenUndo(`UPDATE ${table} SET org_id = $2 WHERE org_id = $1`, [A.orgId, B.orgId]);
    expect(result.error ?? "no error: the rows moved", `${table}: moved rows to another company`).toContain("row-level security policy");
  });

  it.each(WRITABLE)("%s can't update or delete B's rows: they aren't there for A (USING)", async (table) => {
    expect((await asAThenUndo(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [B.orgId])).rowCount).toBe(0);
    expect((await asAThenUndo(`DELETE FROM ${table} WHERE org_id = $1`, [B.orgId])).rowCount).toBe(0);
    // Positive control: A's own rows are there to update.
    expect((await asAThenUndo(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [A.orgId])).rowCount).toBeGreaterThan(0);
  });
});

describe("matrix 3b: company_settings as company A", () => {
  it("refuses a row for B, moving A's row to B, and changing B's row", async () => {
    const insert = await asAThenUndo(
      "INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by) VALUES ($1, 'USD', 1, 1, 'x')",
      [B.orgId],
    );
    expect(insert.error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE company_settings SET org_id = $2 WHERE org_id = $1", [A.orgId, B.orgId])).error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE company_settings SET currency = 'USD' WHERE org_id = $1", [B.orgId])).rowCount).toBe(0);
    // Positive control: A can change its own.
    expect((await asAThenUndo("UPDATE company_settings SET currency = 'USD' WHERE org_id = $1", [A.orgId])).rowCount).toBe(1);
  });

  it("can't be deleted by the connector at all", async () => {
    expect((await asAThenUndo("DELETE FROM company_settings WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });
});

describe("matrix 3c: company_playbook as company A", () => {
  it("refuses a row for B, moving A's row to B, and changing B's row", async () => {
    const insert = await asAThenUndo("INSERT INTO company_playbook (org_id, monthly_target, updated_by) VALUES ($1, 1, 'x')", [B.orgId]);
    expect(insert.error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE company_playbook SET org_id = $2 WHERE org_id = $1", [A.orgId, B.orgId])).error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE company_playbook SET monthly_target = 1 WHERE org_id = $1", [B.orgId])).rowCount).toBe(0);
    // Positive control: A can change its own.
    expect((await asAThenUndo("UPDATE company_playbook SET monthly_target = 1 WHERE org_id = $1", [A.orgId])).rowCount).toBe(1);
  });

  it("can't be deleted by the connector at all", async () => {
    expect((await asAThenUndo("DELETE FROM company_playbook WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });

  it("refuses more items than the tool allows, even written straight to the table", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `term ${i}`);
    expect((await asAThenUndo("UPDATE company_playbook SET product_terms = $2 WHERE org_id = $1", [A.orgId, eleven])).error).toContain("check constraint");
  });
});

describe("matrix 3d: imports and import_rows as company A", () => {
  const importOf = "(SELECT import_id FROM imports WHERE org_id = $1)";

  it("refuses an import for B, moving A's import to B, and changing B's import", async () => {
    const insert = await asAThenUndo(
      "INSERT INTO imports (org_id, import_id, started_by, file_sha256, total_rows) VALUES ($1, gen_random_uuid(), 'x', repeat('b', 64), 1)",
      [B.orgId],
    );
    expect(insert.error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE imports SET org_id = $2 WHERE org_id = $1", [A.orgId, B.orgId])).error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE imports SET updated_at = now() WHERE org_id = $1", [B.orgId])).rowCount).toBe(0);
    // Positive control: A can change its own.
    expect((await asAThenUndo("UPDATE imports SET updated_at = now() WHERE org_id = $1", [A.orgId])).rowCount).toBe(1);
  });

  it("refuses a row recorded for B, and a row of A's under an import that isn't A's", async () => {
    const forB = await asAThenUndo("INSERT INTO import_rows (org_id, import_id, row_number, outcome) VALUES ($1, gen_random_uuid(), 9, 'saved')", [B.orgId]);
    expect(forB.error).toContain("row-level security policy");
    const orphan = await asAThenUndo("INSERT INTO import_rows (org_id, import_id, row_number, outcome) VALUES ($1, gen_random_uuid(), 9, 'saved')", [A.orgId]);
    expect(orphan.error).toContain("foreign key constraint");
    // Positive control: A can record a row of its own import.
    expect((await asAThenUndo(`INSERT INTO import_rows (org_id, import_id, row_number, outcome) VALUES ($1, ${importOf}, 9, 'saved')`, [A.orgId])).rowCount).toBe(1);
  });

  it("can't record the same row of an import twice, or change or delete one", async () => {
    const twice = await asAThenUndo(`INSERT INTO import_rows (org_id, import_id, row_number, outcome) VALUES ($1, ${importOf}, 2, 'saved')`, [A.orgId]);
    expect(twice.error).toContain("duplicate key");
    expect((await asAThenUndo("UPDATE import_rows SET reason = 'x' WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("DELETE FROM import_rows WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("DELETE FROM imports WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });
});

describe("matrix 3e: reports as company A", () => {
  it("refuses a report for B, moving A's report to B, and changing B's report", async () => {
    const insert = await asAThenUndo("INSERT INTO reports (org_id, report_id, started_by, year) VALUES ($1, gen_random_uuid(), 'x', 2002)", [B.orgId]);
    expect(insert.error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE reports SET org_id = $2 WHERE org_id = $1", [A.orgId, B.orgId])).error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE reports SET updated_at = now() WHERE org_id = $1", [B.orgId])).rowCount).toBe(0);
    // Positive control: A can change its own.
    expect((await asAThenUndo("UPDATE reports SET updated_at = now() WHERE org_id = $1", [A.orgId])).rowCount).toBeGreaterThan(0);
  });

  it("can't be deleted by the connector, or published without an approver", async () => {
    expect((await asAThenUndo("DELETE FROM reports WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("UPDATE reports SET status = 'published' WHERE org_id = $1", [A.orgId])).error).toContain("check constraint");
  });
});

describe("matrix 3f: event_outbox as company A", () => {
  const event = "INSERT INTO event_outbox (org_id, seq, name, data, user_id, request_id) VALUES ($1, 999, 'order.created', '{}', 'x', 'matrix')";
  it("refuses an event for B, and A can add its own", async () => {
    expect((await asAThenUndo(event, [B.orgId])).error).toContain("row-level security policy");
    // Positive control.
    expect((await asAThenUndo(event, [A.orgId])).rowCount).toBe(1);
  });

  it("is append only: the connector can't change or delete an event, even its own", async () => {
    expect((await asAThenUndo("UPDATE event_outbox SET data = '{}' WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("DELETE FROM event_outbox WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });
});

describe("matrix 3g: audit_log as company A", () => {
  const line = "INSERT INTO audit_log (org_id, id, at, user_id, request_id, client_id, action, result, duration_ms) VALUES ($1, gen_random_uuid(), now(), 'x', 'matrix', '', 'list_orders', 'ok', 1)";
  it("refuses a line for B, and A can add its own", async () => {
    expect((await asAThenUndo(line, [B.orgId])).error).toContain("row-level security policy");
    // Positive control.
    expect((await asAThenUndo(line, [A.orgId])).rowCount).toBe(1);
  });

  it("is append only: the connector can't change or delete a line, even its own", async () => {
    expect((await asAThenUndo("UPDATE audit_log SET result = 'ok' WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("DELETE FROM audit_log WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });
});

describe("matrix 3h: billing as company A (step 20)", () => {
  it("refuses billing rows for B, and moving A's to B", async () => {
    const id = crypto.randomUUID().replaceAll("-", "");
    expect((await asAThenUndo("INSERT INTO billing_accounts (org_id) VALUES ($1)", [B.orgId])).error).toContain("row-level security policy");
    expect(
      (await asAThenUndo("INSERT INTO billing_checkout_sessions (session_id, org_id, plan, created_by) VALUES ($2, $1, 'pro', 'x')", [B.orgId, `cs_test_${id}`])).error,
    ).toContain("row-level security policy");
    expect(
      (await asAThenUndo("INSERT INTO billing_events (event_id, org_id, type, created, outcome) VALUES ($2, $1, 'x', now(), 'applied')", [B.orgId, `evt_${id}`])).error,
    ).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE billing_accounts SET org_id = $2 WHERE org_id = $1", [A.orgId, B.orgId])).error).toContain("row-level security policy");
    expect((await asAThenUndo("UPDATE billing_accounts SET plan = 'team' WHERE org_id = $1", [B.orgId])).rowCount).toBe(0);
    // Positive control: A's own account is there to change.
    expect((await asAThenUndo("UPDATE billing_accounts SET plan = 'team' WHERE org_id = $1", [A.orgId])).rowCount).toBe(1);
  });

  it("lets the connector delete nothing, change a session only to link its subscription, and never change an event", async () => {
    for (const table of ["billing_accounts", "billing_checkout_sessions", "billing_events"]) {
      expect((await asAThenUndo(`DELETE FROM ${table} WHERE org_id = $1`, [A.orgId])).error, table).toContain("permission denied");
    }
    expect((await asAThenUndo("UPDATE billing_checkout_sessions SET plan = 'team' WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
    expect((await asAThenUndo("UPDATE billing_events SET outcome = 'applied' WHERE org_id = $1", [A.orgId])).error).toContain("permission denied");
  });

  it("the webhook's lookup shows only the named session, only to read, and nothing when no session is named", async () => {
    const [own] = await withOwner(async (db) => (await db.query<{ session_id: string }>("SELECT session_id FROM billing_checkout_sessions WHERE org_id = $1", [A.orgId])).rows);
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => undefined);
    await client.connect();
    try {
      await client.query("BEGIN");
      // No company, no session: nothing at all.
      expect((await client.query("SELECT count(*)::int AS n FROM billing_checkout_sessions")).rows[0].n).toBe(0);
      // A's session named: that one row, and only its own.
      await client.query("SELECT set_config('app.stripe_session', $1, true)", [own!.session_id]);
      const { rows } = await client.query<{ org_id: string }>("SELECT org_id FROM billing_checkout_sessions");
      expect(rows).toEqual([{ org_id: A.orgId }]);
      // Still read only: the lookup gives no right to change the row.
      expect((await client.query("UPDATE billing_checkout_sessions SET completed_at = now()")).rowCount).toBe(0);
      // And no other billing table opens up.
      expect((await client.query("SELECT count(*)::int AS n FROM billing_accounts")).rows[0].n).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.end();
    }
  });
});

// --------------------------------------------------------------- 4. tools

// before: a call to make first (submit_draft needs a draft to submit).
type Call = { args: Record<string, unknown>; own: (r: ToolResult) => boolean; before?: () => Promise<unknown> };
const rows = (r: ToolResult) => (r.structuredContent?.rows ?? []) as unknown[];
const notError = (r: ToolResult) => !r.isError;
const QUESTIONS = ["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "order_summary",
  "largest_orders", "price_changes", "slow_products", "lapsed_customers"];
const COMPARISONS = ["customer_cities", "product_categories", "best_customers", "revenue_by_city", "revenue_by_category"];

// Every tool, with calls that would surface B's rows if the company were lost:
// IDs B also has (1), and IDs only B has (77). `own` is the positive control.
// Filled in by approve_report's call below, once A has started a report.
const approveArgs = { run_id: "" };
const CALLS: Record<string, Call[]> = {
  list_company_members: [{ args: {}, own: (r) => JSON.stringify(r).includes("Matrix A Admin") }],
  list_my_companies: [{ args: {}, own: (r) => JSON.stringify(r).includes(`Company ${A.orgId}`) && !JSON.stringify(r).includes(B.orgId) }],
  get_company_settings: [{ args: {}, own: (r) => JSON.stringify(r).includes("PKR") && !B_SETTINGS.test(JSON.stringify(r)) }],
  update_company_settings: [
    { args: { sales_threshold: 1234.5 }, own: (r) => notError(r) && JSON.stringify(r).includes("PKR") && !B_SETTINGS.test(JSON.stringify(r)) },
  ],
  // B's playbook has "Zebra" in it and B's target is 98765 (B_SETTINGS).
  update_company_playbook: [
    {
      args: { monthly_target: 300000 },
      own: (r) => notError(r) && JSON.stringify(r).includes("Mango juice ships") && !B_SETTINGS.test(JSON.stringify(r)),
    },
  ],
  invite_member: [{ args: { email: "new-person@example.com" }, own: notError }],
  // B's member is no member of A's company, so there is nobody to remove.
  remove_member: [{ args: { email: B_MEMBER_EMAIL }, own: (r) => JSON.stringify(r).includes("isn't a member of your company") }],
  describe_schema: [{ args: { include_flat_sheet: true }, own: (r) => JSON.stringify(r).includes("60 rows in your company") }],
  answer_business_question: QUESTIONS.map((question) => ({ args: { question, limit: 25 }, own: (r) => rows(r).length > 0 })),
  compare_designs: COMPARISONS.map((question) => ({
    args: { question },
    own: (r) => ((r.structuredContent?.normalized ?? []) as unknown[]).length > 0,
  })),
  list_orders: [
    { args: { page_size: 50 }, own: (r) => JSON.stringify(r).includes("SO-1060") },
    { args: { customer_id: 1, page_size: 50 }, own: notError },
    { args: { product_id: 1, page_size: 50 }, own: notError },
    { args: { from: "2026-06-01", to: "2026-06-30" }, own: notError },
  ],
  get_sales_summary: ["month", "product", "customer"].map((group_by) => ({
    args: { group_by, limit: 25 },
    own: (r) => rows(r).length > 0,
  })),
  // Every metric: A's own names and figures, and nothing of B's.
  show_dashboard: [
    ["revenue", "orders", "units", "avg_order_value", "target_progress", "recent_orders"],
    ["sales_by_month", "top_products", "top_customers", "revenue_by_city", "revenue_by_category", "forecast"],
    ["largest_orders", "slow_products", "lapsed_customers", "price_changes"],
  ].map((metrics) => ({
    args: { title: "Matrix", period: { from: "2025-01", to: "2026-12" }, panels: metrics.map((metric) => ({ metric })) },
    own: (r: ToolResult) => notError(r) && ((r.structuredContent?.panels ?? []) as unknown[]).length === metrics.length,
  })),
  open_order_form: [
    { args: {}, own: (r) => JSON.stringify(r).includes("Mango juice") },
    // IDs only B has: nothing of B's may be filled in.
    {
      args: { customer_id: 77, lines: [{ product_id: 77, quantity: 1 }] },
      own: (r) => JSON.stringify(r.structuredContent?.prefill) === JSON.stringify({ customer_id: null, lines: [] }),
    },
  ],
  create_order: [
    { args: { customer_id: 77, lines: [{ product_id: 1, quantity: 1 }] }, own: (r) => JSON.stringify(r).includes("not found in your company") },
    { args: { customer_id: 1, lines: [{ product_id: 77, quantity: 1 }] }, own: (r) => JSON.stringify(r).includes("not found in your company") },
    { args: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] }, own: (r) => notError(r) && JSON.stringify(r).includes("SO-") },
  ],
  // B's rule answers this question as well as A's does: only the company keeps it out.
  search_sales_policy: [
    { args: { question: "How much discount can a new customer get on a first order?" }, own: (r) => JSON.stringify(r).includes("15% off") },
  ],
  find_products: [
    { args: { description: "sweet mango fruit drink" }, own: (r) => JSON.stringify(r).includes("Mango juice") },
    // Words only B's products have: A must abstain, not borrow B's pens.
    { args: { description: "pen for signing invoices", limit: 10 }, own: notError },
  ],
  // The draft tools. IDs only B has (77) are refused as not found; A's own
  // IDs (1, which B also has) show A's names and prices, never B's.
  add_to_draft: [
    { args: { customer_id: 77 }, own: (r) => JSON.stringify(r).includes("not found in your company") },
    { args: { lines: [{ product_id: 77, quantity: 1 }] }, own: (r) => JSON.stringify(r).includes("not found in your company") },
    { args: { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] }, own: (r) => notError(r) && r.structuredContent?.customer !== null },
  ],
  view_draft: [
    {
      args: {},
      before: () => callTool(A, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] }),
      own: (r) => notError(r) && r.structuredContent?.estimated_total !== null,
    },
  ],
  submit_draft: [
    {
      args: {},
      before: () => callTool(A, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] }),
      own: (r) => notError(r) && JSON.stringify(r).includes("SO-") && r.structuredContent?.draft_cleared === true,
    },
  ],
  clear_draft: [{ args: {}, own: notError }],
  // The consumer's own checks are in test/import-consumer.test.ts.
  bulk_import_orders: [
    {
      args: { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-01,buy@zebra.example,Mango juice 1L,1,10" },
      own: (r) => notError(r) && r.structuredContent?.status === "started",
    },
  ],
  get_import_status: [
    {
      args: {},
      before: () => callConfirmed(A, "bulk_import_orders", { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-02,someone@example.com,Mango juice 1L,1,10" }),
      own: (r) => notError(r) && r.structuredContent?.total_rows === 1,
    },
    // An ID that isn't one of theirs; B's real ID is tried in test/tenancy/.
    { args: { import_id: "00000000-0000-4000-8000-000000000000" }, own: (r) => JSON.stringify(r).includes("no import with this ID") },
  ],
  start_sales_report: [{ args: { year: 2026 }, own: (r) => notError(r) && r.structuredContent?.status === "started" }],
  // A client without the Tasks extension gets the run_id answer; the task
  // answer is tried in test/report-tasks.test.ts.
  generate_sales_report: [{ args: { from: "2026-01", to: "2026-02" }, own: (r) => notError(r) && r.structuredContent?.status === "started" }],
  // A's events: the fixture's order.created names Corner Store; B's names
  // Zebra Traders, which must never appear, from any cursor.
  list_recent_events: [
    { args: {}, own: (r) => notError(r) && ((r.structuredContent?.events ?? []) as unknown[]).length > 0 },
    { args: { cursor: "0", limit: 25 }, own: (r) => notError(r) && JSON.stringify(r).includes("Corner Store") },
    { args: { name: "sales.threshold_reached" }, own: notError },
  ],
  get_report_status: [
    {
      args: {},
      before: () => callTool(A, "start_sales_report", { year: 2025 }),
      own: (r) => notError(r) && r.structuredContent?.year === 2025 && r.structuredContent?.started_by_you === true,
    },
    // An ID that isn't one of theirs; B's real ID is tried in test/tenancy/.
    { args: { run_id: "00000000-0000-4000-8000-000000000000" }, own: (r) => JSON.stringify(r).includes("no report with this ID") },
  ],
  // A's own report is found (its ID is in the answer, whatever its status);
  // B's real ID is tried in test/tenancy/.
  approve_report: [
    {
      args: approveArgs,
      before: async () => {
        approveArgs.run_id = (await callTool(A, "start_sales_report", { year: 2023 })).structuredContent?.run_id as string;
      },
      own: (r) => JSON.stringify(r).includes(approveArgs.run_id) && !JSON.stringify(r).includes("no report with this ID"),
    },
  ],
  // A Checkout link for A (BILLING_API=test: no call to Stripe), recorded
  // against A only; B's sessions are never touched.
  upgrade_plan: [{ args: { plan: "pro" }, own: (r) => notError(r) && r.structuredContent?.status === "checkout_created" }],
  // A's own plan and usage, from A's usage object (org:<A>), never B's.
  get_my_plan: [{ args: {}, own: (r) => notError(r) && typeof r.structuredContent?.plan === "string" }],
  // B has a document with the same ID: A's call must add A's own, not replace B's.
  add_policy_document: [
    {
      args: { document_id: "discounts", text: "# Discount rules\n\n1. A new customer may get at most 15% off a first order." },
      own: (r) => notError(r) && r.structuredContent?.previous_passages === 1,
    },
  ],
};

describe("matrix 4: every tool as company A", () => {
  it("covers every tool the server lists", async () => {
    const { tools } = await (await connectAs(A)).listTools();
    // A new tool fails here until it has calls in the matrix.
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(CALLS).sort());
  });

  it.each(Object.keys(CALLS))("%s returns A's data and nothing of B's", { timeout: LONG }, async (tool) => {
      // Confirmed tools make two write calls, so the matrix would run into
      // the rate limit (20 a minute, tested in test/rate-limit.test.ts):
      // each tool starts with an empty count.
      await runInDurableObject(userStateOf(A), (_instance, state) => void (state.storage.sql.exec("DELETE FROM write_calls"), state.storage.sql.exec("DELETE FROM read_calls")));
    for (const call of CALLS[tool]!) {
      await call.before?.();
      // A destructive tool asks for a confirmation first (step 16): given,
      // as a model does once the user agrees, so the matrix sees what it did.
      const result = await callConfirmed(A, tool, call.args);
      const shown = JSON.stringify(result);
      expect(shown, `${tool} ${JSON.stringify(call.args)} leaked B's rows`).not.toMatch(LEAK);
      expect(call.own(result), `${tool} ${JSON.stringify(call.args)}: A's own data missing (positive control): ${shown.slice(0, 300)}`).toBe(true);
    }
  });
});

// ----------------------------------------------- 5. what RLS doesn't cover

// Lesson 19.10: the ways around row-level security, each closed.
describe("matrix 5: the gaps row-level security leaves", () => {
  it("lets the connector call no SECURITY DEFINER function (it would run as the owner, who bypasses RLS)", async () => {
    const reachable = await withOwner(
      async (db) =>
        (
          await db.query(
            `SELECT p.oid::regprocedure::text AS fn
               FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND has_function_privilege($1, p.oid, 'EXECUTE')`,
            [CONNECTOR_ROLE],
          )
        ).rows,
    );
    expect(reachable).toEqual([]);
  });

  it("lets the connector read no view that isn't security_invoker, and no materialized view", async () => {
    // A plain view runs with its OWNER's rights, so it would skip the policies.
    const reachable = await withOwner(
      async (db) =>
        (
          await db.query(
            `SELECT c.oid::regclass::text AS relation, c.relkind
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
                AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)))
                AND has_table_privilege($1, c.oid, 'SELECT')`,
            [CONNECTOR_ROLE],
          )
        ).rows,
    );
    expect(reachable).toEqual([]);
  });

  it("lets neither role TRUNCATE a company table (RLS doesn't apply to TRUNCATE)", async () => {
    const allowed = await withOwner(
      async (db) =>
        (
          await db.query(
            `SELECT r.who, c.oid::regclass::text AS t
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id'
               CROSS JOIN (VALUES ($1::text), (current_user::text)) AS r(who)
              WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
                AND has_table_privilege(r.who, c.oid, 'TRUNCATE')`,
            [CONNECTOR_ROLE],
          )
        ).rows,
    );
    expect(allowed).toEqual([]);
  });

  describe("logs", () => {
    afterEach(() => vi.restoreAllMocks());

    it("keep a failed query's kind and the schema names, never the values it quoted", () => {
      const logged: string[] = [];
      vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
      // What node-postgres throws for a duplicate customer email.
      const error = Object.assign(new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'), {
        code: "23505",
        table: "customers",
        constraint: "customers_org_id_email_key",
        detail: "Key (org_id, email)=(org-secret, ali@quettagrocers.example) already exists.",
      });
      logFailure("create_order", error);
      logFailure("list_orders", new Error('invalid input syntax for type date: "Quetta Grocers"'));
      expect(logged.join("\n")).not.toMatch(/quettagrocers|Quetta|org-secret/);
      expect(logged[0]).toContain('"code":"23505"');
      expect(logged[0]).toContain('"constraint":"customers_org_id_email_key"');
    });
  });
});
