import type { Db } from "./db";

// describe_schema reads the design straight from Postgres's own catalog, so
// it always matches what the migrations created. It returns each table's
// columns, keys and links, and how many rows the caller's company has in it,
// but no sample rows: a small answer the model can explain the design from,
// and no data the model didn't ask for.

// The tables the tools read, in the order a reader meets them. A fixed list
// written here; the model can't name a table.
const NORMALIZED_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
] as const;
const FLAT_SHEET = "staging.flat_sales";
// Migration 0001 gave the flat sheet no table comment, and a migration that
// has run is never edited, so its description lives here.
const FLAT_SHEET_ABOUT =
  "The sales spreadsheet as it arrived, before normalization: one row per order line, with the customer's and product's details typed again on every row. Kept to show the anomalies; the tools answer from the normalized tables.";

export interface ColumnInfo {
  name: string;
  type: string;
  required: boolean;
  about: string | null;
}

export interface TableInfo {
  name: string;
  about: string | null;
  rows_in_your_company: number;
  columns: ColumnInfo[];
  primary_key: string | null;
  foreign_keys: string[];
  unique: string[];
  checks: string[];
}

export async function describeSchema(db: Db, orgId: string, includeFlatSheet: boolean): Promise<TableInfo[]> {
  const tables: string[] = [...NORMALIZED_TABLES];
  if (includeFlatSheet) tables.push(FLAT_SHEET);

  // $1 is a text array of table names, turned into table references (regclass).
  const about = await db.query<{ table_name: string; about: string | null }>(
    `SELECT t::regclass::text AS table_name, obj_description(t::regclass, 'pg_class') AS about
       FROM unnest($1::text[]) WITH ORDINALITY AS u(t, n)
      ORDER BY n`,
    [tables],
  );

  const columns = await db.query<{ table_name: string; name: string; type: string; required: boolean; about: string | null }>(
    `SELECT a.attrelid::regclass::text AS table_name,
            a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS required,
            col_description(a.attrelid, a.attnum) AS about
       FROM pg_attribute a
      WHERE a.attrelid = ANY ($1::regclass[]) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attrelid, a.attnum`,
    [tables],
  );

  // p = primary key, f = foreign key, u = unique, c = check.
  const constraints = await db.query<{ table_name: string; kind: string; definition: string }>(
    `SELECT conrelid::regclass::text AS table_name, contype AS kind, pg_get_constraintdef(oid) AS definition
       FROM pg_constraint
      WHERE conrelid = ANY ($1::regclass[]) AND contype IN ('p', 'f', 'u', 'c')
      ORDER BY conrelid, contype, conname`,
    [tables],
  );

  // How many rows the caller's company has in each table. Fixed SQL, one
  // count per table, every one filtered by the company ($1).
  const [counts] = (
    await db.query<Record<string, number>>(
      `SELECT (SELECT count(*) FROM customers          WHERE org_id = $1)::int AS customers,
              (SELECT count(*) FROM categories         WHERE org_id = $1)::int AS categories,
              (SELECT count(*) FROM products           WHERE org_id = $1)::int AS products,
              (SELECT count(*) FROM orders             WHERE org_id = $1)::int AS orders,
              (SELECT count(*) FROM order_items        WHERE org_id = $1)::int AS order_items,
              (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1)::int AS "staging.flat_sales"`,
      [orgId],
    )
  ).rows;

  return about.rows.map(({ table_name, about }) => {
    const own = constraints.rows.filter((c) => c.table_name === table_name);
    const defs = (kind: string) => own.filter((c) => c.kind === kind).map((c) => c.definition);
    return {
      name: table_name,
      about: about ?? (table_name === FLAT_SHEET ? FLAT_SHEET_ABOUT : null),
      rows_in_your_company: counts?.[table_name] ?? 0,
      columns: columns.rows
        .filter((c) => c.table_name === table_name)
        .map(({ name, type, required, about }) => ({ name, type, required, about })),
      primary_key: defs("p")[0] ?? null,
      foreign_keys: defs("f"),
      unique: defs("u"),
      checks: defs("c"),
    };
  });
}
