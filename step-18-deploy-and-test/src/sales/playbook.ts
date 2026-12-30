import * as z from "zod";
import type { Db } from "../db/client";

/**
 * A company's sales playbook in Neon (migration 0012). Like every query in
 * src/sales/, both filter by org_id themselves as well as running under
 * row-level security. The values are plain data an admin typed in.
 */

// targetMax is the largest value the database column holds (numeric(14,2), migration 0012): a larger one
// would pass validation and then fail in Postgres with an error the person can't act on.
export const PLAYBOOK_LIMITS = { termsChars: 1000, stepChars: 200, steps: 8, targetMax: 999_999_999_999.99 } as const;

export const CompanyPlaybookSchema = z.object({
  monthly_revenue_target: z.number().min(0).max(PLAYBOOK_LIMITS.targetMax).nullable().describe("The monthly revenue target in the company's currency, or null if none is set."),
  product_terms: z.string().max(PLAYBOOK_LIMITS.termsChars).describe("The company's product terms, as entered by its admin. Empty if none."),
  signoff_steps: z.array(z.string().max(PLAYBOOK_LIMITS.stepChars)).max(PLAYBOOK_LIMITS.steps).describe("The sign-off steps, in order."),
  updated_at: z.string().describe("When the playbook last changed, ISO 8601 in UTC."),
});

export type CompanyPlaybook = z.infer<typeof CompanyPlaybookSchema>;

/** The values an admin may change. Each is optional; at least one is given. */
export type PlaybookChanges = Partial<Omit<CompanyPlaybook, "updated_at">>;

const PlaybookChangesSchema = z.strictObject({
  monthly_revenue_target: z.number().min(0).max(PLAYBOOK_LIMITS.targetMax).multipleOf(0.01).nullable().optional(),
  product_terms: z.string().max(PLAYBOOK_LIMITS.termsChars).optional(),
  signoff_steps: z.array(z.string().min(1).max(PLAYBOOK_LIMITS.stepChars)).max(PLAYBOOK_LIMITS.steps).optional(),
});

type Row = { monthly_revenue_target: string | null; product_terms: string | null; signoff_steps: string[]; updated_at: Date };

const COLUMNS = `monthly_revenue_target, product_terms, signoff_steps, updated_at`;

function toPlaybook(row: Row): CompanyPlaybook {
  return {
    // numeric comes back as a string, so it keeps its exact cents.
    monthly_revenue_target: row.monthly_revenue_target === null ? null : Number(row.monthly_revenue_target),
    product_terms: row.product_terms ?? "",
    signoff_steps: row.signoff_steps,
    updated_at: row.updated_at.toISOString(),
  };
}

/** The company's playbook, or null if it has none. */
export async function readPlaybook(db: Db, orgId: string): Promise<CompanyPlaybook | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM public.company_playbook WHERE org_id = $1`, [orgId]);
  return rows[0] ? toPlaybook(rows[0]) : null;
}

/**
 * Creates the company's playbook or changes the given values; values not given
 * keep what they had (COALESCE with a null parameter). The connector may
 * insert only its own company's row: row-level security checks org_id.
 */
export async function upsertPlaybook(db: Db, orgId: string, userId: string, unchecked: PlaybookChanges): Promise<CompanyPlaybook> {
  // The store's own check, so it doesn't rely on every caller having validated (the tool's schema is the friendly one).
  const changes = PlaybookChangesSchema.parse(unchecked);
  const target = changes.monthly_revenue_target ?? null;
  const terms = changes.product_terms ?? null;
  const steps = changes.signoff_steps ?? null;
  const { rows } = await db.query<Row>(
    `INSERT INTO public.company_playbook AS p (org_id, monthly_revenue_target, product_terms, signoff_steps, updated_at, updated_by)
     VALUES ($1, $2::numeric, $3::text, COALESCE($4::text[], '{}'), now(), $5)
     ON CONFLICT (org_id) DO UPDATE
        SET monthly_revenue_target = COALESCE($2::numeric, p.monthly_revenue_target),
            product_terms          = COALESCE($3::text, p.product_terms),
            signoff_steps          = COALESCE($4::text[], p.signoff_steps),
            updated_at             = now(),
            updated_by             = $5
      WHERE p.org_id = $1
      RETURNING ${COLUMNS}`,
    [orgId, target, terms, steps, userId],
  );
  return toPlaybook(rows[0]!);
}
