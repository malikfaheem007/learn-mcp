import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { seedCompany } from "../scripts/seed-my-company";
import { forTenant, placementOf, SHARED_DATABASE } from "../src/db";
import { resolveTenant, resumeTenant, envelopeOf } from "../src/tenant";
import { callWithToken, newIdentity, signedUp, textOf, tokenOf, type Identity } from "./helpers";
import { placeCompany, withOwner } from "./owner-db";
// The tool modules' source text, for the last check in this file.
import compareDesigns from "../src/compare-designs.ts?raw";
import createOrder from "../src/create-order.ts?raw";
import dbModule from "../src/db.ts?raw";
import draftDetails from "../src/draft-details.ts?raw";
import draftTools from "../src/draft-tools.ts?raw";
import userState from "../src/user-state.ts?raw";
import importConsumer from "../src/import-consumer.ts?raw";
import importStatus from "../src/import-status.ts?raw";
import importTools from "../src/import-tools.ts?raw";
import indexModule from "../src/index.ts?raw";
import orderImports from "../src/order-imports.ts?raw";
import reportStatus from "../src/report-status.ts?raw";
import reportTools from "../src/report-tools.ts?raw";
import reportWorkflow from "../src/report-workflow.ts?raw";
import salesReport from "../src/sales-report.ts?raw";
import orders from "../src/orders.ts?raw";
import playbook from "../src/playbook.ts?raw";
import questions from "../src/questions.ts?raw";
import salesSummary from "../src/sales-summary.ts?raw";
import salesTools from "../src/sales-tools.ts?raw";
import schemaInfo from "../src/schema-info.ts?raw";
import skills from "../src/skills.ts?raw";

// The tenant router (src/db.ts, TENANCY.md): a company on the shared tier
// uses the shared database; a company on the dedicated tier uses its own
// database, through its own Hyperdrive binding. Here the dedicated company's
// database is tenant_retail, a second database on this run's branch that got
// the same migrations (vitest.config.ts), behind the binding HYPERDRIVE_RETAIL.

const RETAIL = "HYPERDRIVE_RETAIL";
const DEDICATED = env.TEST_DEDICATED_OWNER_DATABASE_URL;

const place = placeCompany;

// Copies the demo sales into a company, in the database given.
async function seedIn(orgId: string, connectionString: string): Promise<void> {
  await withOwner(async (db) => {
    await db.query("BEGIN");
    await seedCompany(db, orgId);
    await db.query("COMMIT");
  }, connectionString);
}

// How many business rows a company has in one database, counted by the owner.
async function rowsOf(orgId: string, connectionString: string): Promise<number> {
  return withOwner(async (db) => {
    const { rows } = await db.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM categories WHERE org_id = $1) + (SELECT count(*) FROM products WHERE org_id = $1)
             + (SELECT count(*) FROM customers WHERE org_id = $1) + (SELECT count(*) FROM orders WHERE org_id = $1)
             + (SELECT count(*) FROM order_items WHERE org_id = $1) + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1))::int AS n`,
      [orgId],
    );
    return rows[0]?.n ?? 0;
  }, connectionString);
}

const currentDatabase = (ctx: Pick<Identity, "orgId" | "database">) =>
  forTenant(ctx, async (db) => (await db.query<{ db: string; who: string }>("SELECT current_database() AS db, current_user AS who")).rows[0]);

// ------------------------------------------------------------- placement

describe("placement: which database a company's data is in", () => {
  it("puts a company with no row on the shared tier, as every company starts", async () => {
    expect(await placementOf(`org-${crypto.randomUUID()}`)).toEqual({ tier: "shared", database: SHARED_DATABASE });
  });

  it("routes a dedicated company to its own binding, in the request's context and in background work", async () => {
    const admin = await signedUp("admin");
    await place(admin.orgId, RETAIL);

    const result = await resolveTenant(env.DB, { sub: admin.userId, org_id: admin.orgId });
    expect(result).toMatchObject({ ctx: { orgId: admin.orgId, tier: "dedicated", database: RETAIL } });
    expect(await resumeTenant(env.DB, envelopeOf(admin))).toMatchObject({ tier: "dedicated", database: RETAIL });
  });

  it("follows a company that moves back to the shared tier on its next request", async () => {
    const admin = await signedUp("admin");
    await place(admin.orgId, RETAIL);
    await place(admin.orgId, null);
    expect(await resolveTenant(env.DB, { sub: admin.userId, org_id: admin.orgId })).toMatchObject({
      ctx: { tier: "shared", database: SHARED_DATABASE },
    });
  });
});

// ------------------------------------------------------- the right database

describe("forTenant opens the company's own database", () => {
  it("reaches the shared database for a shared company and tenant_retail for the dedicated one, as the connector both times", async () => {
    const shared = await currentDatabase({ orgId: "org-x", database: SHARED_DATABASE });
    const dedicated = await currentDatabase({ orgId: "org-x", database: RETAIL });
    expect(shared).toEqual({ db: new URL(env.TEST_OWNER_DATABASE_URL).pathname.slice(1), who: "stockroom_connector" });
    expect(dedicated).toEqual({ db: "tenant_retail", who: "stockroom_connector" });
  });

  it("keeps row-level security on in the dedicated database too", async () => {
    const orgId = `org-${crypto.randomUUID()}`;
    await seedIn(orgId, DEDICATED);
    const [counts] = await forTenant({ orgId, database: RETAIL }, async (db) =>
      // No company filter on purpose: only the policy decides. The demo
      // company's rows are in this database too (migration 0001).
      (await db.query<{ own: number; others: number }>(
        `SELECT count(*) FILTER (WHERE org_id = $1)::int AS own, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM orders`,
        [orgId],
      )).rows,
    );
    expect(counts).toEqual({ own: 60, others: 0 });
  });
});

// ------------------------------------------- end to end, through /mcp

describe("a dedicated and a shared company, through the real /mcp route", () => {
  let retail: Identity;
  let shared: Identity;

  beforeAll(async () => {
    retail = await signedUp("admin");
    shared = await signedUp("admin");
    await place(retail.orgId, RETAIL);
    // Each company's sales are only in its own database.
    await seedIn(retail.orgId, DEDICATED);
    await seedIn(shared.orgId, env.TEST_OWNER_DATABASE_URL);
  });

  it("answers each company from its own database, with the same tool code", async () => {
    for (const who of [retail, shared]) {
      const result = await callWithToken(await tokenOf(who), "list_orders", { page_size: 50 });
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(JSON.stringify(result)).toContain("SO-1060");
    }
  });

  it("writes a dedicated company's new order into its own database, and nothing into the shared one", async () => {
    const result = await callWithToken(await tokenOf(retail), "create_order", {
      customer_id: 1,
      lines: [{ product_id: 1, quantity: 2 }],
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const countOrders = (url: string) =>
      withOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [retail.orgId])).rows[0]?.n, url);
    expect(await countOrders(DEDICATED)).toBe(61);
    expect(await countOrders(env.TEST_OWNER_DATABASE_URL)).toBe(0);
  });

  it("keeps each company's rows in its own database only", async () => {
    expect(await rowsOf(retail.orgId, env.TEST_OWNER_DATABASE_URL)).toBe(0);
    expect(await rowsOf(shared.orgId, DEDICATED)).toBe(0);
    // Positive controls.
    expect(await rowsOf(retail.orgId, DEDICATED)).toBeGreaterThan(0);
    expect(await rowsOf(shared.orgId, env.TEST_OWNER_DATABASE_URL)).toBeGreaterThan(0);
  });
});

// ------------------------------------------------------------ no fallback

describe("a dedicated company whose database isn't connected", () => {
  it("gets an error, never the shared database", async () => {
    await expect(currentDatabase({ orgId: "org-x", database: "HYPERDRIVE_MISSING" })).rejects.toThrow(/isn't connected/);
    // Only Hyperdrive binding names, never another kind of binding.
    for (const name of ["DATABASE_URL", "TEST_OWNER_DATABASE_URL", "DB", "hyperdrive_retail", ""]) {
      await expect(currentDatabase({ orgId: "org-x", database: name }), name).rejects.toThrow(/not a database binding name/);
    }
  });

  it("can use no tool, and nothing it tries lands in the shared tables", async () => {
    const admin = await signedUp("admin");
    await place(admin.orgId, "HYPERDRIVE_MISSING");
    const token = await tokenOf(admin);
    for (const [tool, args] of [
      ["list_orders", {}],
      ["create_order", { customer_id: 1, lines: [{ product_id: 1, quantity: 1 }] }],
    ] as const) {
      const result = await callWithToken(token, tool, args);
      expect(result.isError, `${tool} ran without its company's database`).toBe(true);
    }
    expect(await rowsOf(admin.orgId, env.TEST_OWNER_DATABASE_URL)).toBe(0);
  });
});

// --------------------------------------------------------- the tenants table

describe("the tenants table", () => {
  it("shows the connector only its own company's row", async () => {
    const [x, y] = [`org-${crypto.randomUUID()}`, `org-${crypto.randomUUID()}`];
    await place(x, RETAIL);
    await place(y, RETAIL);
    const seen = await forTenant({ orgId: x, database: SHARED_DATABASE }, async (db) =>
      (await db.query<{ org_id: string }>("SELECT org_id FROM tenants")).rows.map((r) => r.org_id),
    );
    expect(seen).toEqual([x]);
  });

  it("can't be written by the connector, so no tool call can move a company", async () => {
    const orgId = `org-${crypto.randomUUID()}`;
    for (const sql of [
      "INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_RETAIL')",
      "UPDATE tenants SET tier = 'shared', database_binding = NULL WHERE org_id = $1",
      "DELETE FROM tenants WHERE org_id = $1",
    ]) {
      await expect(
        forTenant({ orgId, database: SHARED_DATABASE }, (db) => db.query(sql, [orgId]), { write: true }),
        sql,
      ).rejects.toThrow("permission denied for table tenants");
    }
  });

  it("refuses a dedicated row with no binding, a shared row with one, and a binding that isn't HYPERDRIVE_<NAME>", async () => {
    for (const [tier, binding] of [
      ["dedicated", null],
      ["shared", RETAIL],
      ["dedicated", "hyperdrive_retail"],
      ["dedicated", "DATABASE_URL"],
      ["premium", null],
    ] as const) {
      const orgId = `org-${crypto.randomUUID()}`;
      await expect(
        withOwner((db) => db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)", [orgId, tier, binding])),
        `${tier} ${binding}`,
      ).rejects.toThrow(/check constraint/);
    }
  });

  it("exists in the dedicated database too, with the same migrations, and stays empty there", async () => {
    const ledger = (url: string) =>
      withOwner(async (db) => (await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name), url);
    const shared = await ledger(env.TEST_OWNER_DATABASE_URL);
    expect(shared).toContain("0007_tenants.sql");
    expect(await ledger(DEDICATED)).toEqual(shared);
    expect(await withOwner(async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM tenants")).rows[0]?.n, DEDICATED)).toBe(0);
  });
});

// ------------------------------------------------------ tools stay unaware

describe("no tool knows which tier it is on", () => {
  // Words only the router should use. A tool that used one could start
  // treating companies differently by tier, which is the router's job alone.
  const TIER_WORDS = /\btier\b|dedicated|HYPERDRIVE|database_binding|connectionString|placementOf|\.database\b|from "pg"/;

  it.each([
    ["src/index.ts", indexModule],
    ["src/sales-tools.ts", salesTools],
    ["src/questions.ts", questions],
    ["src/orders.ts", orders],
    ["src/sales-summary.ts", salesSummary],
    ["src/create-order.ts", createOrder],
    ["src/compare-designs.ts", compareDesigns],
    ["src/schema-info.ts", schemaInfo],
    ["src/playbook.ts", playbook],
    ["src/skills.ts", skills],
    ["src/draft-tools.ts", draftTools],
    ["src/draft-details.ts", draftDetails],
    ["src/user-state.ts", userState],
    ["src/import-tools.ts", importTools],
    ["src/order-imports.ts", orderImports],
    ["src/import-consumer.ts", importConsumer],
    ["src/import-status.ts", importStatus],
    ["src/sales-report.ts", salesReport],
    ["src/report-workflow.ts", reportWorkflow],
    ["src/report-tools.ts", reportTools],
    ["src/report-status.ts", reportStatus],
  ])("%s never mentions the tier, a database binding or the driver", (file, source) => {
    expect(source.length, `${file} was not read`).toBeGreaterThan(100);
    const hit = source.split("\n").findIndex((line) => TIER_WORDS.test(line));
    expect(hit, `${file}:${hit + 1}: ${source.split("\n")[hit]?.trim()}`).toBe(-1);
  });

  it("would catch one: the router itself uses those words (positive control)", () => {
    expect(dbModule).toMatch(TIER_WORDS);
  });
});
