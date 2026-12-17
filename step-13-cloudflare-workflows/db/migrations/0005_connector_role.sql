-- 0005: the connector role, the least-privilege role the Worker connects as.
--
-- Two roles from now on:
--   neondb_owner         owns the tables; runs migrations and the seed script.
--                        Only the scripts in scripts/ use it, from git-ignored
--                        .env.step-06-dev and .env.step-06.
--   stockroom_connector  the Worker's role, reached only through Hyperdrive. It
--                        can read and write business rows, and nothing else:
--                        no schema changes, no TRUNCATE, no other tables.
--
-- Why in a migration and not the Neon console: a role made in the console or
-- the API joins neon_superuser, which has BYPASSRLS, and BYPASSRLS skips every
-- row-level security policy (book lesson 19.8). A role made here with SQL
-- joins nothing and has NOBYPASSRLS. test/roles.test.ts checks both, every run.
--
-- No password here: this file is committed. scripts/set-connector-password.ts
-- sets one with ALTER ROLE and writes the connection string to a git-ignored
-- file. Until then the role can't log in at all.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS
      CONNECTION LIMIT 20;  -- about what one Hyperdrive config opens on the free plan
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_connector' AND (rolbypassrls OR rolsuper)) THEN
    -- Someone made it another way (for example in the console). Fail rather
    -- than hand the Worker a role that skips row-level security.
    RAISE EXCEPTION 'stockroom_connector exists with BYPASSRLS or SUPERUSER: drop it and run the migrations again';
  END IF;
END $$;

-- Reach the schemas, but create nothing in them.
GRANT USAGE ON SCHEMA public  TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- Read and write business rows. Not TRUNCATE (row-level security doesn't
-- apply to it), REFERENCES or TRIGGER. Identity columns need no sequence
-- grant: Postgres calls their sequence itself on INSERT.
GRANT SELECT, INSERT, UPDATE, DELETE
   ON public.customers, public.categories, public.products, public.orders, public.order_items
   TO stockroom_connector;

-- compare_designs and describe_schema read the spreadsheet; nothing writes it.
-- The 1NF and 2NF tables (staging.sales_1nf, orders_2nf, products_2nf,
-- order_lines_2nf) were steps on the way to 3NF, and no tool reads them, so
-- the connector gets no grant on them. Nor on public.schema_migrations.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;
