import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyMigrations, type MigrationFile } from "../scripts/migrate";
import { forTenant } from "../src/db";
import { withOwner } from "./owner-db";

// These run inside the Workers runtime against this run's own Neon branch
// (see vitest.config.ts), so they check real SQL on real Postgres. The server
// reaches it through the HYPERDRIVE binding as the connector role; fixtures
// use the owner (test/owner-db.ts).

const tenant = () => ({ orgId: `org-db-test-${crypto.randomUUID()}`, database: "HYPERDRIVE" });

describe("the connection through Hyperdrive", () => {
  it("connects as the connector role, never the owner", async () => {
    const [who] = await forTenant(tenant(), async (db) => (await db.query<{ role: string }>("SELECT current_user AS role")).rows);
    expect(who).toEqual({ role: "stockroom_connector" });
  });

  it("reaches this run's test branch, not the dev branch", async () => {
    expect(new URL(env.TEST_OWNER_DATABASE_URL).host).toBe(env.TEST_DATABASE_HOST);
    // A row the owner writes on this run's branch is one the connector can read.
    const ctx = tenant();
    const name = `Marker ${crypto.randomUUID()}`;
    await withOwner((db) => db.query("INSERT INTO categories (org_id, name) VALUES ($1, $2)", [ctx.orgId, name]));
    try {
      const rows = await forTenant(ctx, async (db) => (await db.query("SELECT name FROM categories WHERE org_id = $1", [ctx.orgId])).rows);
      expect(rows).toEqual([{ name }]);
    } finally {
      await withOwner((db) => db.query("DELETE FROM categories WHERE org_id = $1", [ctx.orgId]));
    }
  });

  it("sets the company for the transaction only, as a parameter", async () => {
    const ctx = tenant();
    const [setting] = await forTenant(
      ctx,
      async (db) => (await db.query<{ tenant: string }>("SELECT current_setting('app.tenant_id', true) AS tenant")).rows,
    );
    expect(setting).toEqual({ tenant: ctx.orgId });
  });

  it("passes values as parameters, so a quote in the data can't change the query", async () => {
    const name = "O'Brien'; DROP TABLE public.orders; --";
    const [echoed] = await forTenant(tenant(), async (db) => (await db.query<{ name: string }>("SELECT $1::text AS name", [name])).rows);
    expect(echoed?.name).toBe(name);
  });

  it("makes reads read-only unless the tool asks to write", async () => {
    const ctx = tenant();
    await expect(
      forTenant(ctx, (db) => db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Read-only?')", [ctx.orgId])),
    ).rejects.toThrow("read-only transaction");
  });

  it("rolls back everything a call did when it fails", async () => {
    const ctx = tenant();
    await expect(
      forTenant(
        ctx,
        async (db) => {
          await db.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Half done')", [ctx.orgId]);
          throw new Error("the second step failed");
        },
        { write: true },
      ),
    ).rejects.toThrow("the second step failed");
    const { rows } = await withOwner((db) => db.query("SELECT 1 FROM categories WHERE org_id = $1", [ctx.orgId]));
    expect(rows).toEqual([]);
  });
});

// Why set_config's last argument is `true` (book lesson 19.9). Hyperdrive
// hands the same database connection to the next request; this shows, on one
// connection, what that next request would see.
describe("the company setting on a reused connection", () => {
  it("is gone after COMMIT when set with true, but outlives the transaction with false", () =>
    withOwner(async (db) => {
      const current = async () => (await db.query<{ t: string | null }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]?.t;

      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', 'company-a', true)");
      await db.query("COMMIT");
      // Empty, not company-a: the next request starts with no company.
      expect(await current()).toBeFalsy();

      await db.query("BEGIN");
      await db.query("SELECT set_config('app.tenant_id', 'company-a', false)");
      await db.query("COMMIT");
      // The bug forTenant avoids: the next request on this connection would
      // still be company-a.
      expect(await current()).toBe("company-a");
    }));
});

describe("the owner's side", () => {
  it("has the migrations ledger, made when the run applied db/migrations", async () => {
    const [ledger] = await withOwner(
      async (db) => (await db.query<{ ledger: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS ledger")).rows,
    );
    expect(ledger?.ledger).toBe("schema_migrations");
  });
});

// The runner's rules, checked in a scratch schema with its own ledger, so the
// branch's real ledger and tables are left alone. Only the owner may create a
// schema, so this uses the owner's connection, as the migration scripts do.
describe("the migration runner", () => {
  it("applies files once and in order, refuses an edited file, and keeps nothing from a failed one", async () => {
    const schema = `runner_test_${crypto.randomUUID().replace(/-/g, "")}`;
    const ledger = `${schema}.ledger`;
    const files: MigrationFile[] = [
      // Given out of order: the runner sorts by name.
      { name: "0002_add_city.sql", sql: `ALTER TABLE ${schema}.customers ADD COLUMN city text;` },
      { name: "0001_create_customers.sql", sql: `CREATE TABLE ${schema}.customers (id int PRIMARY KEY, name text NOT NULL);` },
    ];

    await withOwner(async (db) => {
      await db.query(`CREATE SCHEMA ${schema}`);
      try {
        const first = await applyMigrations(db, files, ledger);
        expect(first).toEqual({ applied: ["0001_create_customers.sql", "0002_add_city.sql"], skipped: [] });

        // Running again does nothing.
        const second = await applyMigrations(db, files, ledger);
        expect(second).toEqual({ applied: [], skipped: ["0001_create_customers.sql", "0002_add_city.sql"] });

        // The same file checked out with Windows line endings is not a change.
        const crlf = files.map((f) => ({ ...f, sql: f.sql.replace(/\n/g, "\r\n") }));
        await expect(applyMigrations(db, crlf, ledger)).resolves.toMatchObject({ applied: [] });

        // Editing a file that already ran is refused.
        const edited = [files[0]!, { ...files[1]!, sql: `${files[1]!.sql} -- edited` }];
        await expect(applyMigrations(db, edited, ledger)).rejects.toThrow("has already run, but it has changed");

        // A failing file is rolled back and not recorded.
        const broken = [...files, { name: "0003_broken.sql", sql: `CREATE TABLE ${schema}.orders (id int); SELECT * FROM no_such_table;` }];
        await expect(applyMigrations(db, broken, ledger)).rejects.toThrow("0003_broken.sql failed");
        const leftovers = await db.query(
          `SELECT (SELECT count(*) FROM ${ledger} WHERE name = '0003_broken.sql')::int AS recorded,
                  to_regclass('${schema}.orders')::text AS orders_table`,
        );
        expect(leftovers.rows[0]).toEqual({ recorded: 0, orders_table: null });

        // A badly named file is refused before anything runs.
        await expect(applyMigrations(db, [{ name: "add-stuff.sql", sql: "SELECT 1" }], ledger)).rejects.toThrow(
          "must look like 0001_create_tables.sql",
        );
      } finally {
        await db.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    });
  });
});
