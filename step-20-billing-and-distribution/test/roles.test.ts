import { describe, expect, it } from "vitest";
import { CONNECTOR_ROLE } from "../scripts/set-connector-password";
import { forTenant } from "../src/db";
import { withOwner } from "./owner-db";

// The connector role (db/migrations/0005_connector_role.sql) is the Worker's
// only way into the database, so its limits are checked on every run, on this
// run's own throwaway branch.

const tenant = { orgId: `org-roles-test-${crypto.randomUUID()}`, database: "HYPERDRIVE" };

// The one thing that must never be true: BYPASSRLS skips every row-level
// security policy (book lesson 19.8). A role made in the Neon console or API
// gets it through neon_superuser; ours is made in SQL so it doesn't.
describe("the connector role", () => {
  it("has no BYPASSRLS, is no superuser and is not in neon_superuser", async () => {
    const [role] = await withOwner(
      async (db) =>
        (
          await db.query(
            `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb,
                    pg_has_role(oid, 'neon_superuser', 'MEMBER') AS in_neon_superuser
               FROM pg_roles WHERE rolname = $1`,
            [CONNECTOR_ROLE],
          )
        ).rows,
    );
    expect(role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      in_neon_superuser: false,
    });
  });

  it("has exactly the table rights the tools need, and no more", async () => {
    const grants = await forTenant(
      tenant,
      async (db) =>
        (
          await db.query<{ t: string; rights: string }>(
            `SELECT table_schema || '.' || table_name AS t,
                    string_agg(privilege_type, ',' ORDER BY privilege_type) AS rights
               FROM information_schema.role_table_grants
              WHERE grantee = current_user
              GROUP BY 1 ORDER BY 1`,
          )
        ).rows,
    );
    const readWrite = "DELETE,INSERT,SELECT,UPDATE";
    expect(grants).toEqual([
      // Append only: an audit line is never changed or removed (step 16).
      { t: "public.audit_log", rights: "INSERT,SELECT" },
      { t: "public.categories", rights: readWrite },
      // No DELETE: a company's playbook and settings are changed, never removed.
      { t: "public.company_playbook", rights: "INSERT,SELECT,UPDATE" },
      { t: "public.company_settings", rights: "INSERT,SELECT,UPDATE" },
      { t: "public.customers", rights: readWrite },
      // Append only: an event that happened is never changed or removed.
      { t: "public.event_outbox", rights: "INSERT,SELECT" },
      // Never deleted; and once a row's outcome is recorded, never changed.
      { t: "public.import_rows", rights: "INSERT,SELECT" },
      { t: "public.imports", rights: "INSERT,SELECT,UPDATE" },
      { t: "public.order_items", rights: readWrite },
      { t: "public.orders", rights: readWrite },
      // DELETE: add_policy_document replaces a document's old passages.
      { t: "public.policy_documents", rights: readWrite },
      { t: "public.policy_passages", rights: readWrite },
      { t: "public.products", rights: readWrite },
      // A report is stopped or published, never deleted.
      { t: "public.reports", rights: "INSERT,SELECT,UPDATE" },
      // Read only: the tenant router reads a company's placement, and only
      // the owner (scripts/set-tier.ts) may move a company.
      { t: "public.tenants", rights: "SELECT" },
      { t: "staging.flat_sales", rights: "SELECT" },
    ]);
  });

  // Each attempt runs as the connector in a write transaction. If one were
  // ever allowed, the work throws afterwards, so forTenant rolls it back and
  // this throwaway branch keeps its tables for the other tests.
  const refused = async (sql: string, message: string) => {
    await expect(
      forTenant(
        tenant,
        async (db) => {
          await db.query(sql);
          throw new Error(`ALLOWED: ${sql}`);
        },
        { write: true },
      ),
    ).rejects.toThrow(message);
  };

  it("can't change the schema", async () => {
    await refused("CREATE TABLE public.not_allowed (id int)", "permission denied for schema public");
    await refused("ALTER TABLE public.orders ADD COLUMN not_allowed int", "must be owner of table orders");
    await refused("DROP TABLE public.order_items", "must be owner of table order_items");
  });

  it("can't TRUNCATE, which row-level security doesn't cover", async () => {
    await refused("TRUNCATE public.order_items", "permission denied for table order_items");
  });

  it("can't reach tables no tool needs", async () => {
    await refused("SELECT * FROM public.schema_migrations", "permission denied for table schema_migrations");
    await refused("SELECT * FROM staging.orders_2nf", "permission denied for table orders_2nf");
    await refused("INSERT INTO staging.flat_sales (org_id, row_no) VALUES ('x', 1)", "permission denied for table flat_sales");
  });
});
