// The migration runner: applies the numbered SQL files in db/migrations/ to a
// Postgres database, once each and in order, and records each one it ran.
//
//   npm run db:migrate           -> the dev branch (DATABASE_URL in .env.step-18-dev)
//   npm run db:migrate:production   -> the step-18 branch (DATABASE_URL in .env.step-18)
//
// Why our own runner and not a library: it is about 80 lines you can read in
// one sitting, and it does the three things a migration tool must do (book
// lesson 19.6): run each file once, in order, and refuse a file that was
// edited after it ran. The tests import applyMigrations, so the same code
// that changes your Neon branches is the code the tests check.

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

export interface MigrationFile {
  name: string; // for example 0001_staging_flat_sales.sql
  sql: string;
}

export interface MigrationResult {
  applied: string[]; // run now
  skipped: string[]; // already run before, unchanged
}

// Four digits, an underscore, then lowercase words: the number sets the order.
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

export const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");

// The ledger: one row per migration that has run. Its primary key is the file
// name, so the database itself refuses to record the same file twice.
const DEFAULT_LEDGER = "public.schema_migrations";

// Git on Windows may check files out with CRLF line endings and on Linux with
// LF. The checksum ignores that difference, so the same file has the same
// checksum on every machine.
export function checksumOf(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

export async function readMigrationFiles(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  const files: MigrationFile[] = [];
  for (const name of names) files.push({ name, sql: await readFile(path.join(dir, name), "utf8") });
  return files;
}

// Applies every file that hasn't run yet, in name order. Each file runs in its
// own transaction together with its ledger row, so a file either runs fully
// and is recorded, or fails and leaves no trace. `ledger` is a table name
// chosen in code (the tests use a scratch one), never from user input.
export async function applyMigrations(
  client: Client,
  files: MigrationFile[],
  ledger = DEFAULT_LEDGER,
): Promise<MigrationResult> {
  const badNames = files.map((f) => f.name).filter((name) => !FILE_NAME.test(name));
  if (badNames.length > 0) {
    throw new Error(`Migration file names must look like 0001_create_tables.sql: ${badNames.join(", ")}`);
  }
  const ordered = [...files].sort((a, b) => a.name.localeCompare(b.name));

  await client.query(
    `CREATE TABLE IF NOT EXISTS ${ledger} (
       name       text        PRIMARY KEY,
       checksum   text        NOT NULL,
       applied_at timestamptz NOT NULL DEFAULT now()
     )`,
  );
  const { rows } = await client.query<{ name: string; checksum: string }>(`SELECT name, checksum FROM ${ledger}`);
  const alreadyRun = new Map(rows.map((row) => [row.name, row.checksum]));

  const result: MigrationResult = { applied: [], skipped: [] };
  for (const file of ordered) {
    const checksum = checksumOf(file.sql);
    const previous = alreadyRun.get(file.name);
    if (previous !== undefined) {
      // Editing a file that already ran would leave databases that ran the
      // old version different from new ones, with nothing to show it.
      if (previous !== checksum) {
        throw new Error(
          `${file.name} has already run, but it has changed since. Never edit a migration that ran: undo the edit and put the change in a new numbered file.`,
        );
      }
      result.skipped.push(file.name);
      continue;
    }

    await client.query("BEGIN");
    try {
      await client.query(file.sql);
      await client.query(`INSERT INTO ${ledger} (name, checksum) VALUES ($1, $2)`, [file.name, checksum]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${file.name} failed, and nothing from it was kept: ${reason}`);
    }
    result.applied.push(file.name);
  }
  return result;
}

// Connects, applies the files in db/migrations/ and disconnects.
export async function migrate(connectionString: string, dir = MIGRATIONS_DIR): Promise<MigrationResult> {
  const client = new Client({ connectionString });
  // Without a listener, a dropped connection is an unhandled error that
  // crashes the process instead of failing this run with a message.
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    return await applyMigrations(client, await readMigrationFiles(dir));
  } finally {
    await client.end();
  }
}

// Run from the command line (`node scripts/migrate.ts`), not when imported.
if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url || !url.startsWith("postgres")) {
    console.error(
      "DATABASE_URL is not set. Put the owner's Neon connection string in .env.step-18-dev (dev branch) or .env.step-18 (step-18 branch).",
    );
    process.exit(1);
  }
  // Show which database this is, without the password, before changing it.
  console.log(`Migrating ${new URL(url).host}${new URL(url).pathname}`);
  try {
    const { applied, skipped } = await migrate(url);
    for (const name of applied) console.log(`  applied  ${name}`);
    console.log(`${applied.length} applied, ${skipped.length} already applied.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
