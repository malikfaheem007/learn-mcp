import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_NAMES, runComparison } from "../src/compare-designs";
import { createOrder, OrderInputError } from "../src/create-order";
import { draftDetails, draftIdsProblem } from "../src/draft-details";
import { eventsAfter, latestEvents, streamPosition } from "../src/event-outbox";
import { orderFormChoices } from "../src/order-form";
import type { Db } from "../src/db";
import { listOrders, type OrderFilters } from "../src/orders";
import { QUESTION_NAMES, runQuestion } from "../src/questions";
import { GROUP_BYS, salesSummary } from "../src/sales-summary";
import { describeSchema } from "../src/schema-info";
import { embedForTests } from "../src/embeddings";
import { replaceDocument, splitPolicy } from "../src/policies";
import { importStatus } from "../src/import-status";
import { beginImport, giveUpRows, saveRows, stopImport } from "../src/order-imports";
import { searchPolicies, searchProducts } from "../src/search";
import { readPlaybook, writePlaybook } from "../src/playbook";
import { addUp, beginReport, periodScope, readPage, recordProgress, saveReport, stopReport, yearPeriod } from "../src/sales-report";
import { findReport, findTaskReport } from "../src/report-status";
import { readSettings, writeSettings } from "../src/settings";
import { LEAK, seedTwoCompanies } from "./fixtures";
import { newIdentity } from "./helpers";
import { withOwner } from "./owner-db";

// The check of the queries themselves, which the data matrix can't do.
//
// Row-level security is a second guard. If a tool's query forgets its own
// "org_id = $1", RLS still hides the other company's rows, so every tool
// answers correctly and the data matrix passes: the bug is invisible until
// the day RLS is off for that table (a new table without a policy, a role
// with BYPASSRLS, a SECURITY DEFINER function). This test takes RLS away: it
// runs every tool's query code as the owner, which has BYPASSRLS on Neon, so
// each query has only its own WHERE clauses to keep company B out.
//
// It calls the same functions the tools call (src/questions.ts,
// src/orders.ts, ...), with the same arguments, and records every statement
// they send.

const A = newIdentity("member").orgId;
const B = newIdentity("member").orgId;
const ALL_TIME = { from: null, to: null };

// The tables that hold company rows. A statement that reads or writes one of
// them must be given the company.
const COMPANY_TABLE = /\b(customers|categories|products|orders|order_items|flat_sales|sales_1nf|orders_2nf|products_2nf|order_lines_2nf|company_settings|company_playbook|policy_documents|policy_passages|imports|import_rows|reports|event_outbox|audit_log)\b/;

// Who the writes below are by, for the events they record (the tenant envelope).
const CAUSE = { userId: "user-query-check", requestId: "query-check" };

type Sent = { sql: string; params: unknown[] };

// Runs `work` as the owner with RLS out of the picture, inside a transaction
// that is always rolled back (create_order writes), recording each statement.
async function withoutRls<T>(work: (db: Db) => Promise<T>): Promise<{ result: T; sent: Sent[] }> {
  return withOwner(async (client) => {
    const sent: Sent[] = [];
    const recording = new Proxy(client, {
      get(target, key, receiver) {
        if (key !== "query") return Reflect.get(target, key, receiver);
        return (sql: string, params: unknown[] = []) => {
          sent.push({ sql, params });
          return target.query(sql, params);
        };
      },
    }) as Db;
    await client.query("BEGIN");
    try {
      return { result: await work(recording), sent };
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// Every query the tools run, as company A.
const RUNS: Record<string, (db: Db) => Promise<unknown>> = {
  ...Object.fromEntries(QUESTION_NAMES.map((q) => [`answer_business_question ${q}`, (db: Db) => runQuestion(db, A, q, ALL_TIME, 25)])),
  ...Object.fromEntries(COMPARISON_NAMES.map((q) => [`compare_designs ${q}`, (db: Db) => runComparison(db, A, q)])),
  describe_schema: (db) => describeSchema(db, A, true),
  ...Object.fromEntries(
    (
      [
        { from: null, to: null, customer_id: null, product_id: null },
        { from: null, to: null, customer_id: 1, product_id: null },
        { from: null, to: null, customer_id: null, product_id: 1 },
        { from: "2026-06-01", to: "2026-06-30", customer_id: null, product_id: null },
      ] satisfies OrderFilters[]
    ).map((f) => [`list_orders ${JSON.stringify(f)}`, (db: Db) => listOrders(db, A, f, 50, undefined, "user-query-check")]),
  ),
  ...Object.fromEntries(GROUP_BYS.map((g) => [`get_sales_summary ${g}`, (db: Db) => salesSummary(db, A, g, ALL_TIME, 25)])),
  get_company_settings: (db) => readSettings(db, A),
  update_company_settings: (db) => writeSettings(db, A, "user-query-check", { sales_threshold: 500 }),
  // The company-playbook skill is built from this read (src/skills.ts).
  "company-playbook skill": (db) => readPlaybook(db, A),
  update_company_playbook: (db) => writePlaybook(db, A, "user-query-check", { product_terms: ["Cartons of 24"] }),
  search_sales_policy: (db) => searchPolicies(db, A, embedForTests(["How much discount can a new customer get on a first order?"])),
  // A question nothing answers runs the follow-up query (which models are in use) too.
  "search_sales_policy (nothing close)": (db) => searchPolicies(db, A, embedForTests(["weather tomorrow"])),
  find_products: (db) => searchProducts(db, A, embedForTests(["sweet mango fruit drink"]), "sweet mango fruit drink", 10),
  "find_products (only B's pens match)": (db) => searchProducts(db, A, embedForTests(["pen for signing invoices"]), "pen for signing invoices", 10),
  // B has a "discounts" document too: every statement must name A.
  add_policy_document: (db) => {
    const doc = splitPolicy("discounts", "# Discount rules\n\n1. At most 15% off.\n2. Ask the manager above that.");
    return replaceDocument(db, A, "user-query-check", doc, embedForTests(doc.passages.map((p) => p.content)));
  },
  open_order_form: (db) => orderFormChoices(db, A),
  "create_order (A's customer 1 and product 1)": (db) =>
    createOrder(db, A, { customer_id: 1, order_date: "2026-12-01", lines: [{ product_id: 1, quantity: 1 }] }, CAUSE),
  // The event methods' reads (step 15): where A's stream is, and its events.
  "events/poll (A's stream)": async (db) => [await streamPosition(db, A, 60_000), await eventsAfter(db, A, 0, 10, { name: "order.created", minTotal: 1 })],
  // list_recent_events with no cursor: A's latest, of both types.
  "list_recent_events (A's latest)": async (db) => [await latestEvents(db, A, 0, 25), await latestEvents(db, A, 0, 25, "order.created")],
  // The draft tools' reads (the draft itself is in a Durable Object). 77 is
  // an ID only B has, so a check that lost the company would find it.
  "add_to_draft (checks A's customer 1 and product 1)": (db) => draftIdsProblem(db, A, 1, [{ product_id: 1, quantity: 2 }]),
  "add_to_draft (B's customer 77 and product 77)": async (db) => [
    await draftIdsProblem(db, A, 77, []),
    await draftIdsProblem(db, A, undefined, [{ product_id: 77, quantity: 1 }]),
  ],
  // The fixtures give A and B an import with the same fingerprint.
  "bulk_import_orders (the file B also sent)": async (db) => {
    const begun = await beginImport(db, A, "fixture", "a".repeat(64), 2);
    if ("importId" in begun) await stopImport(db, A, begun.importId, "fixture", "failed", "query check");
    return begun;
  },
  "bulk_import_orders (a new file)": (db) => beginImport(db, A, "user-query-check", "c".repeat(64), 2),
  // The queue consumer. Row 2 is A's own; rows 3 and 4 name a customer and a
  // product only B has, so a lookup that lost the company would save them.
  "import consumer (saves A's row, finds B's customer and product nowhere)": async (db) => {
    const begun = await beginImport(db, A, "user-query-check", "d".repeat(64), 4);
    if (!("importId" in begun)) throw new Error("not started");
    const { rows: own } = await db.query<{ email: string; name: string }>(
      "SELECT c.email, p.name FROM customers c JOIN products p ON p.org_id = c.org_id WHERE c.org_id = $1 AND c.customer_id = 1 AND p.product_id = 1",
      [A],
    );
    const { email, name } = own[0]!;
    const result = await saveRows(db, A, "user-query-check", begun.importId, [
      { row: 2, cells: ["2025-03-01", email, name, "1", "10"] },
      { row: 3, cells: ["2025-03-01", "buy@zebra.example", name, "1", "10"] },
      { row: 4, cells: ["2025-03-01", email, "Zebra Pen", "1", "10"] },
    ], CAUSE.requestId);
    expect(result).toEqual({ ignored: false, saved: 1, failed: 2, skipped: 0 });
    const gaveUp = await giveUpRows(db, A, "user-query-check", begun.importId, [{ row: 4, cells: ["x"] }, { row: 5, cells: ["x"] }]);
    expect(gaveUp).toEqual({ ignored: false, saved: 0, failed: 1, skipped: 1 });
    return [result, gaveUp];
  },
  "get_import_status (A's latest)": async (db) => {
    const status = await importStatus(db, A, "fixture", null);
    expect(status).toMatchObject({ total_rows: 2, saved: 1, failed: 1, finished: true });
    return status;
  },
  // The whole sales report, as the Workflow's steps run it. Both companies have
  // orders in 2026, with the same IDs.
  "sales report (A's 2026)": async (db) => {
    const { reportId } = await beginReport(db, A, "user-query-check", yearPeriod(2026));
    const scope = await periodScope(db, A, yearPeriod(2026));
    const page = await readPage(db, A, yearPeriod(2026), "0", scope.lastOrderId);
    expect(page.orders).toBe(scope.orders);
    expect(await recordProgress(db, A, "user-query-check", reportId, 1, scope.pages)).toBe(true);
    expect(await saveReport(db, A, "user-query-check", reportId, addUp(yearPeriod(2026), [page]))).toBe(true);
    const { rows } = await db.query("SELECT summary FROM reports WHERE org_id = $1 AND report_id = $2", [A, reportId]);
    // tasks/get's lookup (step 14).
    expect((await findTaskReport(db, A, "user-query-check", reportId))?.status).toBe("awaiting_approval");
    expect(await stopReport(db, A, reportId, "expired", "query check")).toBe(true);
    return rows;
  },
  "get_report_status (A's latest, as an admin)": async (db) => {
    const own = await findReport(db, A, "fixture", true, null);
    expect(own).toMatchObject({ year: 2001, mine: true });
    return own;
  },
  "view_draft": (db) =>
    draftDetails(db, A, { customer_id: 77, order_date: null, lines: [{ product_id: 1, quantity: 2 }, { product_id: 77, quantity: 1 }], version: 1, updated_at: 0 }),
};

beforeAll(() => seedTwoCompanies(A, B));

// The ID of B's import, which the fixtures made.
const importOfB = async (db: Db) => (await db.query<{ import_id: string }>("SELECT import_id FROM imports WHERE org_id = $1", [B])).rows[0]!.import_id;

describe("the query check (RLS out of the way)", () => {
  it("really runs without row-level security: the owner has BYPASSRLS", async () => {
    // If this ever fails, the checks below prove nothing: RLS would be
    // hiding B's rows from them too.
    const [me] = await withOwner(async (db) => (await db.query("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user")).rows);
    expect(me).toEqual({ rolbypassrls: true });
    // And B's rows are there to be leaked.
    const { result } = await withoutRls(async (db) => (await db.query("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [B])).rows[0]);
    expect(result).toEqual({ n: 1 });
  });

  it.each(Object.keys(RUNS))("%s: keeps company B out by its own WHERE clauses", async (name) => {
    const { result, sent } = await withoutRls(RUNS[name]!);
    expect(JSON.stringify(result), `${name} returned another company's rows`).not.toMatch(LEAK);
    // And every statement that touches a company table was given A as $1.
    for (const { sql, params } of sent) {
      if (COMPANY_TABLE.test(sql)) expect(params[0], `${name} sent a query without the company:\n${sql}`).toBe(A);
    }
  });

  it("create_order: finds B's customer and product nowhere, even without RLS", async () => {
    for (const order of [
      { customer_id: 77, order_date: "2026-12-01", lines: [{ product_id: 1, quantity: 1 }] },
      { customer_id: 1, order_date: "2026-12-01", lines: [{ product_id: 77, quantity: 1 }] },
    ]) {
      await expect(withoutRls((db) => createOrder(db, A, order, CAUSE))).rejects.toThrow(OrderInputError);
    }
  });

  it("the import consumer: B's import ID opens nothing for A, even without RLS", async () => {
    const rows = [{ row: 9, cells: ["2025-03-01", "buy@zebra.example", "Zebra Pen", "1", "10"] }];
    const { result } = await withoutRls(async (db) => {
      const id = await importOfB(db);
      return [await saveRows(db, A, "Zebra-importer", id, rows, CAUSE.requestId), await giveUpRows(db, A, "Zebra-importer", id, rows), await stopImport(db, A, id, "Zebra-importer", "refused", "x"), await importStatus(db, A, "Zebra-importer", id), await importStatus(db, A, "Zebra-importer", null)];
    });
    const ignored = { ignored: true, saved: 0, failed: 0, skipped: 0 };
    expect(result).toEqual([ignored, ignored, false, null, null]);
  });

  it("the sales report: B's report ID opens nothing for A, even without RLS", async () => {
    const { result } = await withoutRls(async (db) => {
      const reportOfB = async () => (await db.query<{ report_id: string }>("SELECT * FROM reports WHERE org_id = $1", [B])).rows[0]!;
      const before = await reportOfB();
      const id = before.report_id;
      const tried = [
        await recordProgress(db, A, "Zebra-reporter", id, 1, 1),
        await saveReport(db, A, "Zebra-reporter", id, addUp(yearPeriod(2026), [])),
        await stopReport(db, A, id, "refused", "x"),
        // get_report_status, as an admin of A, and even as B's starter's ID.
        await findReport(db, A, "fixture", true, id),
        await findReport(db, A, "Zebra-reporter", true, id),
        // tasks/get (step 14), even as B's starter's ID.
        await findTaskReport(db, A, "Zebra-reporter", id),
      ];
      return { tried, unchanged: JSON.stringify(await reportOfB()) === JSON.stringify(before) };
    });
    expect(result).toEqual({ tried: [false, false, false, null, null, null], unchanged: true });
  });
});
