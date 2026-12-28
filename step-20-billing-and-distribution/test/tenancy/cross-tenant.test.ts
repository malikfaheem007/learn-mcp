import { Client, StreamableHTTPClientTransport, type VersionNegotiationOptions } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { companyForToken } from "../../src/auth";
import { COMPARISON_NAMES } from "../../src/compare-designs";
import { forTenant, SHARED_DATABASE } from "../../src/db";
import { QUESTION_NAMES } from "../../src/questions";
import { PLAYBOOK_URI } from "../../src/skills";
import worker from "../../src/index";
import { EVENT_QUEUE } from "../../src/event-consumer";
import { IMPORT_DEAD_LETTER_QUEUE, IMPORT_QUEUE } from "../../src/import-consumer";
import { envelopeOf, resolveTenant, resumeTenant, tenantKey } from "../../src/tenant";
import { userStateOf } from "../../src/user-state";
import { WIDGETS } from "../../src/widgets";
import { B_SETTINGS, LEAK, seedCompanyA, seedCompanyB } from "../fixtures";
import { addMember, callWithToken, callWithTokenConfirmed, newIdentity, rpcWithToken, signedUp, signUpInBrowser, textOf, tokenFor, tokenOf, type Identity, type ToolResult } from "../helpers";
import { placeCompany, withOwner } from "../owner-db";

// The cross-tenant suite (TENANCY.md, "Cross-tenant test results").
//
// Two companies, as deployed:
//   A  shared tier: its rows in the shared database, under row-level security
//   B  dedicated tier: its rows in its own database (tenant_retail, behind
//      HYPERDRIVE_RETAIL), placed there by a row in the tenants table
//
// Every test acts as one company with a real access token (a fresh one per
// call: a token lasts five minutes, and the whole suite takes longer), through the real
// /mcp route (token check, tenant context, tenant router), and tries to reach
// the other company's data. Every attempt must fail, and every check has a
// positive control (the company's OWN data does come back), because an empty
// answer is also what a broken query gives.

const RETAIL = "HYPERDRIVE_RETAIL";
const DEDICATED = env.TEST_DEDICATED_OWNER_DATABASE_URL;
const LONG = 180_000;

// What only A has: demo-copy customer and order names, and its settings.
// What only B has: "Zebra" in every name (LEAK), and its settings (B_SETTINGS).
const A_LEAK = /Quetta|SO-1060|PKR|1234\.5/;
const leaksB = (r: unknown) => LEAK.test(JSON.stringify(r)) || B_SETTINGS.test(JSON.stringify(r));
const leaksA = (r: unknown) => A_LEAK.test(JSON.stringify(r));

let A: Identity; // admin of company A (shared)
let B: Identity; // admin of company B (dedicated)
let both: Identity; // a member of A who is also a member of B
const zebraEmail = `zebra-${crypto.randomUUID()}@example.com`;

beforeAll(async () => {
  A = await signedUp("admin");
  B = await signedUp("admin");
  await addMember(newIdentity("member", B.orgId), "Zebra Person", zebraEmail);
  both = await signedUp("member", A.orgId);
  await env.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)")
    .bind(crypto.randomUUID(), B.orgId, both.userId, new Date().toISOString())
    .run();

  // A's rows in the shared database; B on the dedicated tier, with its rows
  // only in its own database.
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompanyA(db, A.orgId);
    await db.query("COMMIT");
  });
  await placeCompany(B.orgId, RETAIL);
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompanyB(db, B.orgId);
    await db.query("COMMIT");
  }, DEDICATED);

});

// An MCP client with a bearer token, for resources, prompts and skills.
// Skills are read on the 2026-07-28 protocol, whose results carry cacheScope.
async function clientWith(token: string, versionNegotiation?: VersionNegotiationOptions): Promise<Client> {
  const client = new Client({ name: "cross-tenant-test", version: "1.0.0" }, versionNegotiation ? { versionNegotiation } : {});
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
      fetch: (url, init) => {
        const request = new Request(url, init);
        request.headers.set("Host", "localhost");
        request.headers.set("Authorization", `Bearer ${token}`);
        return exports.default.fetch(request);
      },
    }),
  );
  return client;
}

// tools/list through the real route, to see the HTTP status.
const postMcp = (token: string) =>
  exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

const rows = (r: ToolResult) => (r.structuredContent?.rows ?? []) as unknown[];
const notError = (r: ToolResult) => !r.isError;
const has = (text: string) => (r: ToolResult) => JSON.stringify(r).includes(text);
// A ready draft for one company: its own customer 1 and product 1.
const draftFor = async (who: Identity) =>
  callWithToken(await tokenOf(who), "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });

// --------------------------------------------------------------- the setup

describe("the two companies are what the suite says", () => {
  it("routes A to the shared database and B to its own, from the tenants table", async () => {
    expect(await resolveTenant(env.DB, { sub: A.userId, org_id: A.orgId })).toMatchObject({ ctx: { tier: "shared", database: SHARED_DATABASE } });
    expect(await resolveTenant(env.DB, { sub: B.userId, org_id: B.orgId })).toMatchObject({ ctx: { tier: "dedicated", database: RETAIL } });
  });

  it("keeps B's rows only in B's database (positive control: each sees its own orders)", async () => {
    const countOrders = (orgId: string, url: string) =>
      withOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]?.n, url);
    expect(await countOrders(B.orgId, env.TEST_OWNER_DATABASE_URL)).toBe(0);
    expect(await countOrders(B.orgId, DEDICATED)).toBe(1);
    expect(has("SO-1060")(await callWithToken(await tokenOf(A), "list_orders", { page_size: 50 }))).toBe(true);
    expect(has("Zebra Traders")(await callWithToken(await tokenOf(B), "list_orders", {}))).toBe(true);
  });
});

// ------------------------------------------------------------ every tool

// Every tool, with calls that would surface the other company's rows if the
// company were lost: IDs both have (1), IDs only B has (77), B's member's
// email. `own` is the positive control.
// before: a call to make first (submit_draft needs a draft to submit).
type Call = { args: Record<string, unknown>; own: (r: ToolResult) => boolean; before?: () => Promise<unknown> };
function callsFor(self: "A" | "B"): Record<string, Call[]> {
  const approveArgs = { run_id: "" };
  const isA = self === "A";
  return {
    list_company_members: [{ args: {}, own: has("Tenant admin") }],
    list_my_companies: [{ args: {}, own: has(`Company ${isA ? A.orgId : B.orgId}`) }],
    describe_schema: [{ args: { include_flat_sheet: true }, own: isA ? has("60 rows in your company") : notError }],
    answer_business_question: QUESTION_NAMES.map((question) => ({
      args: { question, limit: 25 },
      own: isA ? (r: ToolResult) => rows(r).length > 0 : notError,
    })),
    compare_designs: COMPARISON_NAMES.map((question) => ({ args: { question }, own: notError })),
    list_orders: [
      { args: { page_size: 50 }, own: has(isA ? "SO-1060" : "Zebra Traders") },
      // Guessed IDs: 77 exists only in B.
      { args: { customer_id: 77, page_size: 50 }, own: isA ? has('"total_matching":0') : notError },
      { args: { product_id: 77, page_size: 50 }, own: isA ? has('"total_matching":0') : notError },
    ],
    get_sales_summary: ["month", "product", "customer"].map((group_by) => ({ args: { group_by, limit: 25 }, own: notError })),
    // Every metric, over every month either company has: B's names (Zebra)
    // and figures must never reach A's dashboard, and A's never B's.
    show_dashboard: [
      { metrics: ["revenue", "orders", "target_progress", "top_customers", "top_products", "recent_orders"] },
      { metrics: ["revenue_by_city", "revenue_by_category", "largest_orders", "slow_products", "lapsed_customers", "price_changes"] },
      { metrics: ["sales_by_month", "forecast", "units", "avg_order_value"] },
    ].map(({ metrics }) => ({
      args: { title: "Isolation", period: { from: "2025-01", to: "2026-12" }, panels: metrics.map((metric) => ({ metric })) },
      // Positive control: every panel is filled; B's first set shows its own order (Zebra Traders, June 2026).
      own: (r: ToolResult) =>
        notError(r) &&
        ((r.structuredContent?.panels ?? []) as unknown[]).length === metrics.length &&
        (isA || !metrics.includes("recent_orders") || has("Zebra Traders")(r)),
    })),
    get_company_settings: [{ args: {}, own: has(isA ? "PKR" : "ZAR") }],
    update_company_settings: [{ args: { fiscal_year_start_month: isA ? 7 : 2 }, own: has(isA ? "PKR" : "ZAR") }],
    update_company_playbook: [{ args: { monthly_target: isA ? 250000 : 98765 }, own: has(isA ? "Mango juice ships" : "Zebra pens") }],
    invite_member: [{ args: { email: `invitee-${crypto.randomUUID()}@example.com` }, own: notError }],
    remove_member: [
      // B's member is no member of A, and A's admin is no member of B.
      { args: { email: isA ? zebraEmail : `${A.userId}@example.com` }, own: has("isn't a member of your company") },
    ],
    open_order_form: [
      // The form lists only the company's own customers and products.
      { args: {}, own: has(isA ? "Mango juice" : "Zebra Traders") },
      // IDs only B has (77): A's form fills in nothing; B's fills in its own.
      {
        args: { customer_id: 77, lines: [{ product_id: 77, quantity: 1 }] },
        own: isA ? (r) => JSON.stringify(r.structuredContent?.prefill) === JSON.stringify({ customer_id: null, lines: [] }) : notError,
      },
    ],
    create_order: [
      { args: { customer_id: 77, lines: [{ product_id: 1, quantity: 1 }] }, own: isA ? has("not found in your company") : notError },
      { args: { customer_id: 1, lines: [{ product_id: 77, quantity: 1 }] }, own: isA ? has("not found in your company") : notError },
      { args: { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] }, own: (r) => notError(r) && has("SO-")(r) },
    ],
    // The same question for both: each company's own rule answers it, and a
    // search that lost the company would return the other's rule as well.
    search_sales_policy: [
      {
        args: { question: "How much discount can a new customer get on a first order?" },
        // A's rule has no word A_LEAK knows, so B's check names it outright.
        own: isA ? has("15% off") : (r) => has("Zebra customers")(r) && !has("15% off")(r),
      },
    ],
    find_products: [
      { args: { description: "sweet mango fruit drink" }, own: isA ? has("Mango juice") : (r) => notError(r) && !has("Mango")(r) },
      { args: { description: "pen for signing invoices" }, own: isA ? (r) => notError(r) && !has("Pen")(r) : has("Zebra Pen") },
    ],
    // The draft tools. A guessing B's IDs (77) is told they don't exist; each
    // company's draft shows only its own names (B's are all "Zebra").
    add_to_draft: [
      { args: { customer_id: 77 }, own: isA ? has("not found in your company") : has("Zebra Two") },
      { args: { lines: [{ product_id: 77, quantity: 1 }] }, own: isA ? has("not found in your company") : has("Zebra Ink") },
      { args: { customer_id: 1, lines: [{ product_id: 1, quantity: 2 }] }, own: isA ? (r) => notError(r) && !has("Zebra")(r) : has("Zebra Pen") },
    ],
    view_draft: [
      {
        args: {},
        before: () => draftFor(isA ? A : B),
        own: isA ? (r) => notError(r) && r.structuredContent?.customer !== null : has("Zebra Traders"),
      },
    ],
    submit_draft: [
      {
        args: {},
        before: () => draftFor(isA ? A : B),
        own: (r) => notError(r) && has("SO-")(r) && r.structuredContent?.draft_cleared === true,
      },
    ],
    clear_draft: [{ args: {}, own: notError }],
    // The same file from both companies: each gets an import of its own.
    bulk_import_orders: [
      {
        args: { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-01,buy@zebra.example,Zebra Pen,1,10" },
        own: (r) => notError(r) && r.structuredContent?.status === "started",
      },
    ],
    get_import_status: [
      {
        args: {},
        before: async () =>
          callWithTokenConfirmed(await tokenOf(isA ? A : B), "bulk_import_orders", { csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-02,buy@zebra.example,Zebra Pen,1,10" }),
        own: (r) => notError(r) && r.structuredContent?.total_rows === 1,
      },
    ],
    // The same year in both companies: each gets a report of its own.
    start_sales_report: [{ args: { year: 2026 }, own: (r) => notError(r) && r.structuredContent?.status === "started" }],
    // The same months in both companies: each gets a report of its own.
    generate_sales_report: [{ args: { from: "2026-01", to: "2026-02" }, own: (r) => notError(r) && r.structuredContent?.status === "started" }],
    get_report_status: [
      {
        args: {},
        before: async () => callWithToken(await tokenOf(isA ? A : B), "start_sales_report", { year: 2025 }),
        own: (r) => notError(r) && r.structuredContent?.year === 2025,
      },
    ],
    // Each company's admin approves its own new report: it is found (its ID
    // is in the answer), whether it is still being built or has stopped.
    approve_report: [
      {
        args: approveArgs,
        before: async () => {
          approveArgs.run_id = (await callWithToken(await tokenOf(isA ? A : B), "start_sales_report", { year: 2023 })).structuredContent?.run_id as string;
        },
        own: (r) => has(approveArgs.run_id)(r) && !has("no report with this ID")(r),
      },
    ],
    // Each company's events, from the start of its stream: the fixture's
    // order.created (Corner Store for A, Zebra Traders for B) is in it, and
    // so are the orders this suite has made, none of the other company's.
    list_recent_events: [
      { args: { cursor: "0", limit: 25 }, own: has(isA ? "Corner Store" : "Zebra Traders") },
      { args: {}, own: (r) => notError(r) && ((r.structuredContent?.events ?? []) as unknown[]).length > 0 },
    ],
    // Each company's admin gets its own Checkout link (BILLING_API=test).
    upgrade_plan: [{ args: { plan: "pro" }, own: (r) => notError(r) && r.structuredContent?.status === "checkout_created" }],
    // Each company sees its own plan and usage, counted in its own object.
    get_my_plan: [{ args: {}, own: (r) => notError(r) && typeof r.structuredContent?.plan === "string" }],
    // Each company adds a document with the same ID: each must get its own,
    // as a new document, never replacing (or seeing) the other's.
    add_policy_document: [
      {
        args: { document_id: "delivery", text: `# ${isA ? "Delivery rules" : "Zebra delivery rules"}

1. Orders confirmed before noon ship the same day.` },
        // Checked on the structured result: has() searches JSON, where quotes are escaped.
        own: (r) =>
          notError(r) &&
          r.structuredContent?.title === (isA ? "Delivery rules" : "Zebra delivery rules") &&
          r.structuredContent?.replaced === false,
      },
    ],
  };
}

// The tools the suite tries, which must be every tool the server lists.
const TOOL_NAMES = [
  "list_company_members", "list_my_companies", "describe_schema", "answer_business_question", "compare_designs", "list_orders",
  "get_sales_summary", "show_dashboard", "get_company_settings", "update_company_settings", "invite_member", "remove_member", "create_order",
  "search_sales_policy", "find_products", "add_policy_document", "open_order_form", "update_company_playbook",
  "add_to_draft", "view_draft", "submit_draft", "clear_draft", "bulk_import_orders", "get_import_status",
  "start_sales_report", "get_report_status", "approve_report", "generate_sales_report", "list_recent_events",
  "upgrade_plan", "get_my_plan",
];

describe("1. every tool, as each company, finds nothing of the other", () => {
  it("covers every tool the server lists", async () => {
    const { tools } = await (await clientWith(await tokenOf(A))).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(Object.keys(callsFor("A")).sort()).toEqual([...TOOL_NAMES].sort());
  });

  // One test per tool and company, so each has its own time limit and a
  // failure names the tool.
  it.each(TOOL_NAMES)("as A (shared), %s finds nothing of B's, which is in B's own database", { timeout: LONG }, async (tool) => {
    // Confirmed tools make two write calls; each tool starts with an empty
    // rate-limit count (the limit is tested in test/rate-limit.test.ts).
    await runInDurableObject(userStateOf(A), (_instance, state) => void (state.storage.sql.exec("DELETE FROM write_calls"), state.storage.sql.exec("DELETE FROM read_calls")));
    for (const call of callsFor("A")[tool]!) {
      await call.before?.();
      // Destructive tools are confirmed first (step 16), as a model does once the user agrees.
      const result = await callWithTokenConfirmed(await tokenOf(A), tool, call.args);
      expect(leaksB(result), `${tool} ${JSON.stringify(call.args)} leaked B's data`).toBe(false);
      expect(call.own(result), `${tool} ${JSON.stringify(call.args)}: A's own data missing: ${JSON.stringify(result).slice(0, 300)}`).toBe(true);
    }
  });

  it.each(TOOL_NAMES)("as B (dedicated), %s finds nothing of A's, which is in the shared database", { timeout: LONG }, async (tool) => {
    // Confirmed tools make two write calls; each tool starts with an empty
    // rate-limit count (the limit is tested in test/rate-limit.test.ts).
    await runInDurableObject(userStateOf(B), (_instance, state) => void (state.storage.sql.exec("DELETE FROM write_calls"), state.storage.sql.exec("DELETE FROM read_calls")));
    for (const call of callsFor("B")[tool]!) {
      await call.before?.();
      const result = await callWithTokenConfirmed(await tokenOf(B), tool, call.args);
      expect(leaksA(result), `${tool} ${JSON.stringify(call.args)} leaked A's data`).toBe(false);
      expect(call.own(result), `${tool} ${JSON.stringify(call.args)}: B's own data missing: ${JSON.stringify(result).slice(0, 300)}`).toBe(true);
    }
  });
});

// -------------------------------------------------------- guessed IDs

describe("2. guessed IDs and cursors", () => {
  // The answer for another company's ID must be word for word the answer for
  // an ID nobody has, or the difference itself tells A that B has it.
  const sameShape = (text: string) => text.replace(/\d+/g, "#");

  it("answers B's customer and product IDs exactly as IDs that don't exist", async () => {
    for (const field of ["customer_id", "product_id"] as const) {
      const order = (id: number) =>
        field === "customer_id"
          ? { customer_id: id, lines: [{ product_id: 1, quantity: 1 }] }
          : { customer_id: 1, lines: [{ product_id: id, quantity: 1 }] };
      const bs = await callWithToken(await tokenOf(A), "create_order", order(77));
      const nobodys = await callWithToken(await tokenOf(A), "create_order", order(999_999));
      expect(bs.isError).toBe(true);
      expect(sameShape(textOf(bs))).toBe(sameShape(textOf(nobodys)));
    }
  });

  it("answers B's member's email exactly as an email nobody has", async () => {
    const bs = textOf(await callWithToken(await tokenOf(A), "remove_member", { email: zebraEmail }));
    const nobodys = textOf(await callWithToken(await tokenOf(A), "remove_member", { email: "nobody@example.com" }));
    expect(bs.replace(zebraEmail, "<email>")).toBe(nobodys.replace("nobody@example.com", "<email>"));
  });

  it("answers B's real import ID exactly as an ID nobody has, though B can read it", async () => {
    const { import_id } = (await callWithTokenConfirmed(await tokenOf(B), "bulk_import_orders", {
      csv: "order_date,customer_email,product,quantity,unit_price\n2025-03-03,buy@zebra.example,Zebra Pen,1,10",
    })).structuredContent as { import_id: string };
    expect((await callWithToken(await tokenOf(B), "get_import_status", { import_id })).structuredContent).toMatchObject({ import_id });
    const bs = await callWithToken(await tokenOf(A), "get_import_status", { import_id });
    expect(bs.isError).toBe(true);
    expect(bs).toEqual(await callWithToken(await tokenOf(A), "get_import_status", { import_id: crypto.randomUUID() }));
  });

  it("answers B's real report run ID exactly as an ID nobody has, though B's admin can read it", { timeout: LONG }, async () => {
    const { run_id } = (await callWithToken(await tokenOf(B), "start_sales_report", { year: 2024 })).structuredContent as { run_id: string };
    expect((await callWithToken(await tokenOf(B), "get_report_status", { run_id })).structuredContent).toMatchObject({ run_id });
    const bs = await callWithToken(await tokenOf(A), "get_report_status", { run_id });
    expect(bs.isError).toBe(true);
    expect(bs).toEqual(await callWithToken(await tokenOf(A), "get_report_status", { run_id: crypto.randomUUID() }));
    const approved = await callWithToken(await tokenOf(A), "approve_report", { run_id });
    expect(approved.isError).toBe(true);
    expect(approved).toEqual(await callWithToken(await tokenOf(A), "approve_report", { run_id: crypto.randomUUID() }));
  });

  it("answers B's real task ID on tasks/get, tasks/update and tasks/cancel exactly as an ID nobody has, and leaves B's task alone", { timeout: LONG }, async () => {
    // 14 months around B's order of 2026-06-15: B's task stops to ask B to
    // confirm the size, and waits.
    const created = await rpcWithToken(await tokenOf(B), "tools/call", { name: "generate_sales_report", arguments: { from: "2025-07", to: "2026-08" } });
    const taskId = created.result?.taskId as string;
    expect(created.result).toMatchObject({ resultType: "task", status: "working" });
    const nobodys = crypto.randomUUID();
    const answer = { confirm_size: { action: "accept", content: { confirm: true } } };
    for (const [method, params] of [
      ["tasks/get", (id: string) => ({ taskId: id })],
      ["tasks/update", (id: string) => ({ taskId: id, inputResponses: answer })],
      ["tasks/cancel", (id: string) => ({ taskId: id })],
    ] as const) {
      const asA = await rpcWithToken(await tokenOf(A), method, params(taskId));
      expect(asA.error, method).toEqual({ code: -32602, message: "Task not found" });
      expect(asA, method).toEqual(await rpcWithToken(await tokenOf(A), method, params(nobodys)));
      expect(JSON.stringify(asA)).not.toContain(B.orgId);
    }
    // A's update and cancel did nothing: B's task is still B's, unfinished.
    const bs = await rpcWithToken(await tokenOf(B), "tasks/get", { taskId });
    expect(["working", "input_required"]).toContain(bs.result?.status);
    // B cancels its own task: that one is found, and its run is stopped.
    expect((await rpcWithToken(await tokenOf(B), "tasks/cancel", { taskId })).error).toBeUndefined();
    expect((await rpcWithToken(await tokenOf(B), "tasks/get", { taskId })).result?.status).toBe("cancelled");
  });

  it("refuses B's list_orders cursor, and shows nothing of B's with it", async () => {
    // B has one order, so make a page of size 1 over two of B's own: add one.
    await callWithToken(await tokenOf(B), "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });
    const bCursor = (await callWithToken(await tokenOf(B), "list_orders", { page_size: 1 })).structuredContent?.next_cursor as string;
    expect(bCursor).toBeTruthy();
    const withB = await callWithToken(await tokenOf(A), "list_orders", { page_size: 1, cursor: bCursor });
    expect(withB.isError).toBe(true);
    expect(textOf(withB)).toContain("made for another person or company");
    expect(leaksB(withB)).toBe(false);
  });
});

// ------------------------------------------- resources, prompts and URIs

describe("3. resources, prompts and guessed URIs", () => {
  it("lists only the widgets as resources, and their HTML holds none of B's data", async () => {
    const client = await clientWith(await tokenOf(A));
    const { resources } = await client.listResources();
    // The only resources are the MCP Apps screens (src/widgets.ts): the same
    // HTML for every company, with no company data in it.
    expect(resources.map((r) => r.uri).sort()).toEqual(Object.values(WIDGETS).map((w) => w.uri).sort());
    for (const { uri } of resources) {
      const read = await client.readResource({ uri });
      expect(leaksB(read), `${uri} leaked B's data`).toBe(false);
    }
  });

  it("offers no prompts, and opens no URI or prompt name guessed from B", async () => {
    const client = await clientWith(await tokenOf(A));
    const attempts: [string, () => Promise<unknown>][] = [
      ["resources/read company URI", () => client.readResource({ uri: `stockroom://companies/${B.orgId}/orders` })],
      ["resources/read note URI", () => client.readResource({ uri: `note://org:${B.orgId}/1` })],
      ["resources/read KV-style URI", () => client.readResource({ uri: `kv://org:${B.orgId}:settings` })],
      ["prompts/list", () => client.listPrompts()],
      ["prompts/get", () => client.getPrompt({ name: "sales_report", arguments: { org_id: B.orgId } })],
    ];
    for (const [name, attempt] of attempts) {
      let outcome: unknown;
      try {
        outcome = await attempt();
      } catch (error) {
        outcome = String(error);
      }
      // A list may come back empty; anything else must be an error.
      if (typeof outcome === "object" && outcome !== null) {
        expect(Object.values(outcome).flat(), name).toEqual([]);
      } else {
        expect(String(outcome), name).toMatch(/error/i);
      }
      expect(leaksB(outcome), `${name} leaked B's data`).toBe(false);
    }
  });
});

// ------------------------------------------------------------- skills

describe("3b. skills: each company gets its own playbook, and only its own", () => {
  const MODERN = { mode: { pin: "2026-07-28" } } as const;
  const skillsOf = async (who: Identity) => {
    const client = await clientWith(await tokenOf(who), MODERN);
    return { client, skills: new SkillsClient(client) };
  };
  // What each company's playbook says (test/fixtures.ts), and what only the
  // other company's says.
  const OWN = { A: "Mango juice ships", B: "Zebra pens" } as const;
  const leaks = (self: "A" | "B", r: unknown) => (self === "A" ? leaksB(r) : leaksA(r));

  it.each(["A", "B"] as const)("as %s: skills/list, skills/get and resources/read show only its own playbook, cached private", { timeout: LONG }, async (self) => {
    const { client, skills } = await skillsOf(self === "A" ? A : B);
    const listing = await skills.list();
    expect(listing.cacheScope).toBe("private");
    expect(listing.skills.map((s) => s.uri)).toContain(PLAYBOOK_URI);
    expect(leaks(self, listing), "skills/list").toBe(false);

    const { skill, cacheScope } = await skills.get(PLAYBOOK_URI);
    expect(cacheScope).toBe("private");
    const file = await skills.read(skill);
    expect(file.verified).toBe(true);
    expect(file.text).toContain(OWN[self]);
    expect(leaks(self, file.text), "skills/get + read").toBe(false);

    // The plain resources/read a client without the SkillsClient would send.
    const raw = await client.readResource({ uri: PLAYBOOK_URI });
    expect(JSON.stringify(raw)).toContain(OWN[self]);
    expect(leaks(self, raw), "resources/read").toBe(false);
  });

  it("gives both companies the same URI with different content, so different digests", async () => {
    const digestOf = async (who: Identity) =>
      (await (await skillsOf(who)).skills.get(PLAYBOOK_URI)).skill.resources;
    expect(JSON.stringify(await digestOf(A))).not.toBe(JSON.stringify(await digestOf(B)));
  });

  it("offers a company with no playbook no playbook at all, and answers as for a skill nobody has", async () => {
    const none = await signedUp("admin");
    const { client, skills } = await skillsOf(none);
    const listing = await skills.list();
    expect(listing.skills.map((s) => s.uri)).not.toContain(PLAYBOOK_URI);
    // Positive control: the shared skill is there.
    expect(listing.skills.map((s) => s.uri)).toContain("skill://stockroom/monthly-sales-review/SKILL.md");

    const errorOf = async (attempt: () => Promise<unknown>) => {
      try {
        return `no error: ${JSON.stringify(await attempt())}`;
      } catch (error) {
        return String(error);
      }
    };
    const nobodys = "skill://stockroom/no-such-skill/SKILL.md";
    const sameShape = (text: string, uri: string) => text.replaceAll(uri, "<uri>");
    for (const [name, attempt] of [
      ["skills/get", (uri: string) => skills.get(uri)],
      ["resources/read", (uri: string) => client.readResource({ uri })],
    ] as const) {
      const playbook = await errorOf(() => attempt(PLAYBOOK_URI));
      expect(playbook, name).not.toMatch(/^no error/);
      expect(sameShape(playbook, PLAYBOOK_URI), name).toBe(sameShape(await errorOf(() => attempt(nobodys)), nobodys));
      expect(leaksA(playbook) || leaksB(playbook), name).toBe(false);
    }
  });
});

// ------------------------------------------------------------ KV keys

describe("4. KV keys", () => {
  it("keeps each company's cached settings under its own key, and serves A only A's", async () => {
    // Both read their settings, so both are cached.
    expect(has("ZAR")(await callWithToken(await tokenOf(B), "get_company_settings"))).toBe(true);
    const a = await callWithToken(await tokenOf(A), "get_company_settings");
    expect(has("PKR")(a)).toBe(true);
    expect(leaksB(a)).toBe(false);
    expect(await env.CACHE.get(`org:${B.orgId}:settings`, "json")).toMatchObject({ currency: "ZAR" });
    expect(await env.CACHE.get(`org:${A.orgId}:settings`, "json")).toMatchObject({ currency: "PKR" });
  });

  it("can't build B's key from A's context, whatever the parts", () => {
    for (const parts of [["settings"], ["cache", "orders"]]) {
      expect(tenantKey(A, ...parts).startsWith(`org:${A.orgId}:`)).toBe(true);
    }
    for (const bad of [`org:${B.orgId}:settings`, `../${B.orgId}`, `${B.orgId}:settings`, ""]) {
      expect(() => tenantKey(A, bad), bad).toThrow();
    }
  });

  it("lists nothing of B's under A's prefix", async () => {
    const { keys } = await env.CACHE.list({ prefix: `org:${A.orgId}:` });
    expect(keys.map((k) => k.name).filter((name) => name.includes(B.orgId))).toEqual([]);
  });
});

// ------------------------------------------------- 4b. Durable Objects

// Each draft lives in a UserState object named org:<orgId>:user:<userId>
// (src/user-state.ts). The same person in two companies must get two drafts,
// and nobody's draft may show up in another company.
describe("4b. Durable Objects: a draft belongs to one user in one company", () => {
  it("keeps the draft of a person who is in both companies apart, one per company", { timeout: LONG }, async () => {
    const inA = await tokenFor({ sub: both.userId, org_id: A.orgId });
    const inB = await tokenFor({ sub: both.userId, org_id: B.orgId });
    await callWithTokenConfirmed(inA, "clear_draft", {});
    await callWithTokenConfirmed(inB, "clear_draft", {});

    // Product 1 exists in both companies: the same IDs, two different drafts.
    const builtInA = await callWithToken(inA, "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 3 }] });
    const builtInB = await callWithToken(inB, "add_to_draft", { customer_id: 77, lines: [{ product_id: 77, quantity: 5 }] });
    expect(notError(builtInA) && notError(builtInB)).toBe(true);

    const seenInA = await callWithToken(inA, "view_draft", {});
    const seenInB = await callWithToken(inB, "view_draft", {});
    expect(leaksB(seenInA)).toBe(false);
    expect(seenInA.structuredContent).toMatchObject({ customer_id: 1, lines: [{ product_id: 1, quantity: 3 }] });
    expect(leaksA(seenInB)).toBe(false);
    expect(seenInB.structuredContent).toMatchObject({ customer: "Zebra Two", lines: [{ product: "Zebra Ink", quantity: 5 }] });

    // Clearing one leaves the other.
    await callWithTokenConfirmed(inB, "clear_draft", {});
    expect((await callWithToken(inA, "view_draft", {})).structuredContent).toMatchObject({ lines: [{ product_id: 1, quantity: 3 }] });
    await callWithTokenConfirmed(inA, "clear_draft", {});
  });

  it("never shows one company's draft to another company's admin", { timeout: LONG }, async () => {
    await callWithToken(await tokenOf(A), "add_to_draft", { customer_id: 1, lines: [{ product_id: 1, quantity: 4 }] });
    const seenByB = await callWithToken(await tokenOf(B), "view_draft", {});
    expect(leaksA(seenByB)).toBe(false);
    expect(JSON.stringify(seenByB.structuredContent)).not.toContain('"quantity":4');
    await callWithTokenConfirmed(await tokenOf(A), "clear_draft", {});
  });
});

// ------------------------------------- a query with its WHERE removed

describe("5. a query with its WHERE clause removed: row-level security still blocks it", () => {
  const TABLES = ["orders", "order_items", "customers", "products", "categories", "company_settings", "company_playbook", "policy_documents", "policy_passages", "imports", "import_rows", "reports", "event_outbox", "audit_log", "staging.flat_sales"];
  const companiesIn = (ctx: { orgId: string; database: string }, table: string) =>
    forTenant(ctx, async (db) => (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id));

  it.each(TABLES)("%s: A sees only A in the shared database, and B only B in its own", async (table) => {
    expect(await companiesIn({ orgId: A.orgId, database: SHARED_DATABASE }, table)).toEqual([A.orgId]);
    expect(await companiesIn({ orgId: B.orgId, database: RETAIL }, table)).toEqual([B.orgId]);
  });

  it.each(TABLES)("%s: even sent to B's database by a router bug, A sees none of B's rows", async (table) => {
    expect(await companiesIn({ orgId: A.orgId, database: RETAIL }, table)).toEqual([]);
  });

  it("hides B's row in the tenants table from A (positive control: B sees its own)", async () => {
    const placements = (orgId: string) =>
      forTenant({ orgId, database: SHARED_DATABASE }, async (db) => (await db.query<{ org_id: string }>("SELECT org_id FROM tenants")).rows.map((r) => r.org_id));
    expect(await placements(A.orgId)).toEqual([]);
    expect(await placements(B.orgId)).toEqual([B.orgId]);
  });
});

// ------------------------------- switching to a company you aren't in

describe("6. switching to a company the user doesn't belong to", () => {
  it("refuses a token that names B for A's user (403)", async () => {
    expect((await postMcp(await tokenFor({ sub: A.userId, org_id: B.orgId }))).status).toBe(403);
  });

  it("refuses a tool argument that names B", async () => {
    for (const extra of [{ org_id: B.orgId }, { company_id: B.orgId }, { tenant: B.orgId }]) {
      const result = await callWithToken(await tokenOf(A), "list_orders", extra);
      expect(result.isError, JSON.stringify(extra)).toBe(true);
      expect(leaksB(result)).toBe(false);
    }
  });

  it("never puts B in A's user's token, even if the session claims B", async () => {
    expect(await companyForToken(env.DB, A.userId, B.orgId)).toBe(A.orgId);
  });

  it("won't make B the active company of an outsider's signed-in session", async () => {
    const outsider = await signUpInBrowser(`outsider-${crypto.randomUUID()}@example.com`);
    const res = await outsider.send("/api/auth/organization/set-active", { organizationId: B.orgId });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const session = (await (await outsider.send("/api/auth/get-session")).json()) as { session: { activeOrganizationId: string | null } };
    expect(session.session.activeOrganizationId).not.toBe(B.orgId);
  });

  it("won't resume background work for B as A's user", async () => {
    expect(await resumeTenant(env.DB, { orgId: B.orgId, userId: A.userId, requestId: "cross-tenant" })).toBeNull();
  });

  it("saves nothing from a queue message that mixes the two companies", { timeout: LONG }, async () => {
    // The import the fixtures gave B: row 2 saved, row 3 failed, in B's own
    // database. One more row of it, sent in four wrong names.
    const inB = <T extends object>(sql: string) => withOwner(async (db) => (await db.query<T>(sql, [B.orgId])).rows, DEDICATED);
    const [bs] = await inB<{ import_id: string }>("SELECT import_id FROM imports WHERE org_id = $1 AND started_by = 'Zebra-importer'");
    const rows = [{ row: 9, cells: ["2025-03-01", "buy@zebra.example", "Zebra Pen", "1", "10"] }];
    const bodies = [
      { tenant: envelopeOf(A), importId: bs!.import_id, rows },
      { tenant: { ...envelopeOf(A), orgId: B.orgId }, importId: bs!.import_id, rows },
      { tenant: { ...envelopeOf(B), orgId: A.orgId }, importId: bs!.import_id, rows },
      { tenant: envelopeOf(B), importId: bs!.import_id, rows },
    ];
    const everything = async () => ({
      importOfB: await withOwner(async (db) => (await db.query("SELECT * FROM imports WHERE org_id = $1 AND import_id = $2", [B.orgId, bs!.import_id])).rows, DEDICATED),
      rowsOfB: await withOwner(async (db) => (await db.query("SELECT * FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_number", [B.orgId, bs!.import_id])).rows, DEDICATED),
      inShared: await withOwner(async (db) => (await db.query("SELECT org_id, import_id FROM import_rows WHERE import_id = $1", [bs!.import_id])).rows),
    });
    const before = await everything();
    expect(before.rowsOfB).toHaveLength(2);
    for (const queue of [IMPORT_QUEUE, IMPORT_DEAD_LETTER_QUEUE]) {
      const batch = createMessageBatch(queue, bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts: 1, body })));
      await worker.queue(batch);
      const { explicitAcks } = await getQueueResult(batch, createExecutionContext());
      expect(explicitAcks).toEqual(["m0", "m1", "m2", "m3"]);
    }
    expect(await everything()).toEqual(before);
  });
});

// -------------------------------------------------- access after removal

describe("7. access after removal", () => {
  it("refuses the removed person in B on their next call, while A still lets them in", { timeout: LONG }, async () => {
    const inB = await tokenFor({ sub: both.userId, org_id: B.orgId });
    const inA = await tokenFor({ sub: both.userId, org_id: A.orgId });
    // Before: a member of both, seeing each company's own data.
    expect(has("Zebra Traders")(await callWithToken(inB, "list_orders", {}))).toBe(true);
    expect(has("SO-1060")(await callWithToken(inA, "list_orders", { page_size: 50 }))).toBe(true);

    const removal = await callWithTokenConfirmed(await tokenOf(B), "remove_member", { email: `${both.userId}@example.com` });
    expect(removal.structuredContent).toMatchObject({ removed: true });

    // The token for B is still unexpired, but the next call is refused.
    expect((await postMcp(inB)).status).toBe(403);
    const after = await callWithToken(inB, "list_orders", {});
    expect(after.isError).toBe(true);
    expect(leaksB(after)).toBe(false);
    // Their company A is untouched, and B can no longer go in their token.
    expect(has("SO-1060")(await callWithToken(inA, "list_orders", { page_size: 50 }))).toBe(true);
    expect(await companyForToken(env.DB, both.userId, B.orgId)).toBe(A.orgId);
  });
});

// ------------------------------------------------------------- 8. events

describe("8. events: one company never receives another's", () => {
  type Polled = { events: { eventId: string; data: Record<string, unknown> }[] };
  const pollFromStart = async (who: Identity) =>
    (await rpcWithToken(await tokenOf(who), "events/poll", { name: "order.created", cursor: "0", maxEvents: 100 })).result as unknown as Polled;

  it("events/poll from the very start shows each company only its own events, on either tier", { timeout: LONG }, async () => {
    const a = await pollFromStart(A);
    const b = await pollFromStart(B);
    // Positive control: each has its own fixture event.
    expect(JSON.stringify(a)).toContain("Corner Store");
    expect(JSON.stringify(b)).toContain("Zebra Traders");
    expect(leaksB(a), "A's poll leaked B's events").toBe(false);
    expect(leaksA(b), "B's poll leaked A's events").toBe(false);
    // The two streams share no event.
    const ids = new Set(a.events.map((e) => e.eventId));
    expect(b.events.filter((e) => ids.has(e.eventId))).toEqual([]);
  });

  it("delivers each company's new order only to its own webhook, and a repeated queue message delivers nothing twice", { timeout: LONG }, async () => {
    // A fake web for the two receivers only: their DNS answers a public
    // address, and each receiver echoes the challenge and accepts events.
    // Every other request goes out as usual.
    const hits: { host: string; id: string | null; body: string }[] = [];
    const realFetch = globalThis.fetch;
    const web = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname === "cloudflare-dns.com" && url.searchParams.get("name")?.endsWith(".receiver.dev")) {
        const v4 = url.searchParams.get("type") === "A";
        return Response.json({ Status: 0, Answer: v4 ? [{ type: 1, data: "93.184.216.34" }] : [] });
      }
      if (!url.hostname.endsWith(".receiver.dev")) return realFetch(input, init);
      const body = typeof init?.body === "string" ? init.body : "{}";
      const parsed = JSON.parse(body) as { type?: string; challenge?: string };
      if (parsed.type === "verification") return Response.json({ challenge: parsed.challenge });
      hits.push({ host: url.hostname, id: new Headers(init?.headers).get("webhook-id"), body });
      return new Response("ok");
    });
    // Nothing in the background: the test hands the queue its messages.
    const sends = vi.spyOn(env.EVENTS, "send").mockResolvedValue(undefined as never);
    try {
      const hostA = `a-${crypto.randomUUID().slice(0, 8)}.receiver.dev`;
      const hostB = `b-${crypto.randomUUID().slice(0, 8)}.receiver.dev`;
      const secret = () => `whsec_${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
      const subscribe = async (who: Identity, host: string) => {
        const answer = await rpcWithToken(await tokenOf(who), "events/subscribe", {
          name: "order.created",
          arguments: {},
          delivery: { mode: "webhook", url: `https://${host}/mcp/events`, secret: secret() },
        });
        expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
        return answer.result as { id: string };
      };
      const subA = await subscribe(A, hostA);
      const subB = await subscribe(B, hostB);

      // One order in each company: customer 1 and product 1 exist in both.
      const orderIn = async (who: Identity) => {
        const made = await callWithToken(await tokenOf(who), "create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] });
        expect(made.isError, textOf(made)).toBeFalsy();
        return made.structuredContent?.order_no as string;
      };
      const orderA = await orderIn(A);
      const orderB = await orderIn(B);

      // The queue delivers at least once: the same batch twice.
      const deliver = async () => {
        const batch = createMessageBatch(
          EVENT_QUEUE,
          [{ tenant: envelopeOf(A) }, { tenant: envelopeOf(B) }].map((body, i) => ({ id: `e${i}`, timestamp: new Date(), attempts: 1, body })),
        );
        await worker.queue(batch);
        const { explicitAcks, retryMessages } = await getQueueResult(batch, createExecutionContext());
        expect(explicitAcks.sort()).toEqual(["e0", "e1"]);
        expect(retryMessages).toEqual([]);
      };
      await deliver();
      await deliver();

      const atA = hits.filter((h) => h.host === hostA);
      const atB = hits.filter((h) => h.host === hostB);
      // Each receiver got its own company's new order, once.
      expect(atA.map((h) => JSON.parse(h.body).data.order_no)).toEqual([orderA]);
      expect(atB.map((h) => JSON.parse(h.body).data.order_no)).toEqual([orderB]);
      expect(atA.some((h) => leaksB(h.body)), "A's webhook got B's data").toBe(false);
      expect(atB.some((h) => leaksA(h.body)), "B's webhook got A's data").toBe(false);
      expect(JSON.parse(atB[0]!.body).data.customer).toBe("Zebra Traders");

      // The webhook's ID is the event's ID, the same one list_recent_events
      // shows: what a client compares to ignore a copy it already has.
      const listed = await callWithToken(await tokenOf(A), "list_recent_events", { limit: 25 });
      const listedIds = (listed.structuredContent?.events as { event_id: string }[]).map((e) => e.event_id);
      expect(listedIds).toContain(atA[0]!.id);
      expect(JSON.stringify(listed)).not.toContain(atB[0]!.id);

      // Each subscriber can end only its own subscription.
      const unsubscribe = async (who: Identity, host: string) =>
        rpcWithToken(await tokenOf(who), "events/unsubscribe", { name: "order.created", arguments: {}, delivery: { url: `https://${host}/mcp/events` } });
      expect((await unsubscribe(A, hostB)).error).toBeDefined();
      expect((await unsubscribe(A, hostA)).error).toBeUndefined();
      expect((await unsubscribe(B, hostB)).error).toBeUndefined();
      expect([subA.id, subB.id].every(Boolean)).toBe(true);
    } finally {
      web.mockRestore();
      sends.mockRestore();
    }
  });
});

// ------------------------------------------- confirmations (step 16)

describe("a confirmation made in one company is refused in another", () => {
  // invite_member as admin needs a confirmation, and the same arguments make
  // sense in both companies, so only the confirmation's binding to the
  // company and user can stop the replay (src/confirm.ts).
  const invitesIn = async (orgId: string, email: string) =>
    (await env.DB.prepare("SELECT count(*) AS n FROM invitation WHERE organizationId = ? AND email = ?").bind(orgId, email).first<{ n: number }>())!.n;

  it("A's form state, replayed by B with the same arguments and the right answer: -32602, nothing done in either company", async () => {
    const args = { email: `cross-${crypto.randomUUID()}@example.com`, role: "admin" };
    const asked = await rpcWithToken(await tokenOf(A), "tools/call", { name: "invite_member", arguments: args }, { elicitation: "form" });
    const requestState = (asked.result as { requestState?: string } | undefined)?.requestState;
    expect(requestState, JSON.stringify(asked)).toBeTruthy();
    const replay = await rpcWithToken(
      await tokenOf(B),
      "tools/call",
      { name: "invite_member", arguments: args, inputResponses: { confirm: { action: "accept", content: { confirm_text: args.email } } }, requestState },
      { elicitation: "form" },
    );
    expect(replay.error?.code).toBe(-32602);
    expect(await invitesIn(A.orgId, args.email)).toBe(0);
    expect(await invitesIn(B.orgId, args.email)).toBe(0);
  });

  it("A's fallback token, replayed by B: refused, nothing done in either company", async () => {
    const args = { email: `cross-${crypto.randomUUID()}@example.com`, role: "admin" };
    const first = await callWithToken(await tokenOf(A), "invite_member", args);
    const token = (first.structuredContent?.confirmation as { token?: string } | undefined)?.token;
    expect(token, textOf(first)).toBeTruthy();
    const replay = await callWithToken(await tokenOf(B), "invite_member", { ...args, confirmation: token });
    expect(replay.isError).toBe(true);
    expect(textOf(replay)).toContain("made for a different call");
    expect(await invitesIn(A.orgId, args.email)).toBe(0);
    expect(await invitesIn(B.orgId, args.email)).toBe(0);
  });
});
