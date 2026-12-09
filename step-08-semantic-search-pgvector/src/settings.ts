import { z } from "zod";
import type { Db } from "./db";

// A company's settings (db/migrations/0008_company_settings.sql): the SQL,
// and one schema used for the tool's output, the KV cache and the database
// row. The tools (src/company-tools.ts) run these inside forTenant, so the
// company is set for the transaction, and every query still names the
// company itself.

export const CURRENCY = z
  .string()
  .regex(/^[A-Z]{3}$/, "Use a three-letter ISO 4217 code in capitals, such as PKR or USD.")
  .describe("The company's currency, as an ISO 4217 code such as PKR, USD or AED.");
export const FISCAL_YEAR_START_MONTH = z
  .number()
  .int()
  .min(1)
  .max(12)
  .describe("The month the company's financial year starts: 1 = January ... 12 = December.");
export const SALES_THRESHOLD = z
  .number()
  .min(0)
  .max(1_000_000_000)
  .multipleOf(0.01)
  .describe("The order total, in the company's currency, from which an order counts as a large sale.");

export const Settings = z.object({
  currency: CURRENCY,
  fiscal_year_start_month: FISCAL_YEAR_START_MONTH,
  sales_threshold: SALES_THRESHOLD,
  updated_at: z.string().describe("When an admin last changed them (ISO 8601)."),
});
export type Settings = z.infer<typeof Settings>;

// What update_company_settings may change. Every field is optional, so an
// admin can change one setting; the first time, all three are needed.
export type SettingsChange = Partial<Pick<Settings, "currency" | "fiscal_year_start_month" | "sales_threshold">>;

// A change the admin can fix, shown as a recoverable error.
export class SettingsInputError extends Error {}

type SettingsRow = { currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: Date };

// numeric comes back from Postgres as a string, to keep every digit; two
// decimals fit a JavaScript number exactly enough for a threshold.
const toSettings = (row: SettingsRow): Settings => ({
  currency: row.currency,
  fiscal_year_start_month: row.fiscal_year_start_month,
  sales_threshold: Number(row.sales_threshold),
  updated_at: row.updated_at.toISOString(),
});

const COLUMNS = "currency, fiscal_year_start_month, sales_threshold, updated_at";

// The company's settings, or null if it has none yet. There is no default
// row to fall back on: another company's values are never a default.
export async function readSettings(db: Db, orgId: string): Promise<Settings | null> {
  const { rows } = await db.query<SettingsRow>(`SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1`, [orgId]);
  return rows[0] ? toSettings(rows[0]) : null;
}

// Changes some or all settings and returns the result. Runs in a write
// transaction: the row is locked while it changes, so two admins saving at
// once can't mix their values.
export async function writeSettings(db: Db, orgId: string, userId: string, change: SettingsChange): Promise<Settings> {
  const { rows } = await db.query<SettingsRow>(
    `SELECT ${COLUMNS} FROM company_settings WHERE org_id = $1 FOR UPDATE`,
    [orgId],
  );
  const current = rows[0] ? toSettings(rows[0]) : null;
  const next = {
    currency: change.currency ?? current?.currency,
    fiscal_year_start_month: change.fiscal_year_start_month ?? current?.fiscal_year_start_month,
    sales_threshold: change.sales_threshold ?? current?.sales_threshold,
  };
  const missing = Object.entries(next)
    .filter(([, value]) => value === undefined)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new SettingsInputError(
      `Your company has no settings yet, so the first update needs all three: currency, fiscal_year_start_month and sales_threshold. Missing: ${missing.join(", ")}. Ask the user for them, then call update_company_settings again.`,
    );
  }
  const saved = await db.query<SettingsRow>(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE
       SET currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING ${COLUMNS}`,
    [orgId, next.currency, next.fiscal_year_start_month, next.sales_threshold, userId],
  );
  return toSettings(saved.rows[0]!);
}
