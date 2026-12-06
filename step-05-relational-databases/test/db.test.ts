import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { applyMigrations, type MigrationFile } from "../scripts/migrate";
import { withClient } from "../src/db";

// These run inside the Workers runtime against this run's own Neon branch
// (see vitest.config.ts), so they check real SQL on real Postgres.

describe("the Neon connection", () => {
  it("talks to this run's test branch, not the dev branch", () => {
    expect(new URL(env.DATABASE_URL).host).toBe(env.TEST_DATABASE_HOST);
  });

  it("runs a query from the Worker", async () => {
    const answer = await withClient(async (db) => (await db.query<{ answer: number }>("SELECT 40 + 2 AS answer")).rows[0]);
    expect(answer).toEqual({ answer: 42 });
  });

  it("passes values as parameters, so a quote in the data can't change the query", async () => {
    const name = "O'Brien'; DROP TABLE public.schema_migrations; --";
    const echoed = await withClient(async (db) => (await db.query<{ name: string }>("SELECT $1::text AS name", [name])).rows[0]);
    expect(echoed?.name).toBe(name);
  });

  it("has the migrations ledger, made when the run applied db/migrations", async () => {
    const ledger = await withClient(
      async (db) => (await db.query<{ ledger: string | null }>("SELECT to_regclass('public.schema_migrations')::text AS ledger")).rows[0],
    );
    expect(ledger?.ledger).toBe("schema_migrations");
  });
});

// The runner's rules, checked in a scratch schema with its own ledger, so the
// branch's real ledger and tables are left alone.
describe("the migration runner", () => {
  it("applies files once and in order, refuses an edited file, and keeps nothing from a failed one", async () => {
    const schema = `runner_test_${crypto.randomUUID().replace(/-/g, "")}`;
    const ledger = `${schema}.ledger`;
    const files: MigrationFile[] = [
      // Given out of order: the runner sorts by name.
      { name: "0002_add_city.sql", sql: `ALTER TABLE ${schema}.customers ADD COLUMN city text;` },
      { name: "0001_create_customers.sql", sql: `CREATE TABLE ${schema}.customers (id int PRIMARY KEY, name text NOT NULL);` },
    ];

    await withClient(async (db) => {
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
