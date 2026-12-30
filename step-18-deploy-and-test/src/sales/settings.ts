import * as z from "zod";
import type { Db } from "../db/client";

/**
 * A company's settings in Neon (migration 0009). Like every query in
 * src/sales/, both filter by org_id themselves as well as running under
 * row-level security, so the query check can prove it.
 */

export const CompanySettingsSchema = z.object({
  currency: z.string().describe("ISO 4217 code the company reports in, such as USD or PKR."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the fiscal year starts in, 1 = January."),
  sales_threshold: z.number().min(0).describe("An order total at or above this, in the company's currency, is a large sale. 0 = none chosen."),
  updated_at: z.string().describe("When the settings last changed, ISO 8601 in UTC."),
});

export type CompanySettings = z.infer<typeof CompanySettingsSchema>;

/** The values an admin may change. Every field is optional; at least one is given. */
export type SettingsChanges = Partial<Omit<CompanySettings, "updated_at">>;

/** A sales threshold above this is surely a typo (a hundred million). */
export const MAX_THRESHOLD = 100_000_000;

/**
 * The store's own check of what it is about to write, so it doesn't rely on every caller having validated.
 * The tool's schema (src/tools/settings-inputs.ts) is the friendly one, with plain messages and the ISO
 * currency list; this one only keeps a bad value out of the database. The database has its own checks too.
 */
const SettingsChangesSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  fiscal_year_start_month: z.number().int().min(1).max(12).optional(),
  sales_threshold: z.number().min(0).max(MAX_THRESHOLD).multipleOf(0.01).optional(),
});

type Row = { currency: string; fiscal_year_start_month: number; sales_threshold: string; updated_at: Date };

const COLUMNS = `currency, fiscal_year_start_month, sales_threshold, updated_at`;

function toSettings(row: Row): CompanySettings {
  return {
    currency: row.currency,
    fiscal_year_start_month: row.fiscal_year_start_month,
    // numeric comes back as a string, so it keeps its exact cents.
    sales_threshold: Number(row.sales_threshold),
    updated_at: row.updated_at.toISOString(),
  };
}

/** The company's settings, or null if it has no row (not onboarded properly). */
export async function readSettings(db: Db, orgId: string): Promise<CompanySettings | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM public.company_settings WHERE org_id = $1`, [orgId]);
  return rows[0] ? toSettings(rows[0]) : null;
}

/**
 * Changes the given values and returns the new settings, or null if the
 * company has no row. Values not given keep what they had (COALESCE with a
 * null parameter). Never inserts: the connector has no INSERT on this table.
 */
export async function updateSettings(
  db: Db,
  orgId: string,
  userId: string,
  unchecked: SettingsChanges,
): Promise<CompanySettings | null> {
  const changes = SettingsChangesSchema.parse(unchecked);
  const { rows } = await db.query<Row>(
    `UPDATE public.company_settings
        SET currency                = COALESCE($2, currency),
            fiscal_year_start_month = COALESCE($3, fiscal_year_start_month),
            sales_threshold         = COALESCE($4, sales_threshold),
            updated_at              = now(),
            updated_by              = $5
      WHERE org_id = $1
      RETURNING ${COLUMNS}`,
    [
      orgId,
      changes.currency ?? null,
      changes.fiscal_year_start_month ?? null,
      changes.sales_threshold ?? null,
      userId,
    ],
  );
  return rows[0] ? toSettings(rows[0]) : null;
}
