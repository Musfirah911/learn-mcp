import { expect, inject } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { type Db, withClient } from "../src/db/client";
import { withOwnerDb } from "./db";

/**
 * Two companies for the isolation tests: Alice's and Bob's.
 *
 * Both get the demo sales, so every tool has real rows to return for either of
 * them. Alice also gets rows nobody else has, each carrying ALICE_MARKER, so a
 * leak of her data into Bob's answers is easy to spot. Her marker order is by
 * far the largest, so it tops every ranking it could appear in.
 */

/** Text in every row only Alice has. Searched for case-insensitively. */
export const ALICE_MARKER = "ZZ-ALICE-ONLY";
/** Alice's marker order number (an order number can't hold the marker). */
export const ALICE_ORDER_NO = "SO-2025-9001";
export const ALICE_CUSTOMER = `${ALICE_MARKER} Traders`;
export const ALICE_EMAIL = "buyer@zz-alice-only.example";
export const ALICE_PRODUCT = `${ALICE_MARKER} Widget`;

/** What Alice's marker rows are called inside the database. */
export type AliceIds = {
  customerId: string;
  productId: string;
  orderId: string;
  /** One of Alice's demo products, not yet on her marker order. */
  spareProductId: string;
};

/**
 * Puts a company in the tenants catalog of the shared test database (as the
 * owner, the way `npm run tenants:set` does), replacing any row it had. The
 * Worker refuses a company with no row, so signInWithOAuth registers every
 * test user's company as shared; a test can move one to enterprise or remove it.
 */
export async function setTenant(
  orgId: string,
  placement: { tier: "shared" } | { tier: "enterprise"; dbBinding: string } | null,
): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await db.query(`DELETE FROM public.tenants WHERE org_id = $1`, [orgId]);
      if (placement) {
        await db.query(`INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, $2, $3)`, [
          orgId,
          placement.tier,
          placement.tier === "enterprise" ? placement.dbBinding : null,
        ]);
      }
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
  // Its settings row in the database its data lives in, as onboarding
  // (npm run tenants:set) makes it. A binding the test run has no database
  // for gets none: the Worker refuses that company before any tool runs.
  if (placement?.tier === "shared") await withOwnerDb((db) => ensureSettingsRow(db, orgId));
  if (placement?.tier === "enterprise" && placement.dbBinding === "HYPERDRIVE_ENTERPRISE_1") {
    await withClient(inject("enterpriseOwnerDatabaseUrl"), (db) => ensureSettingsRow(db, orgId));
  }
}

/** The company's settings row with the defaults, if it has none (migration 0009). */
export async function ensureSettingsRow(db: Db, orgId: string): Promise<void> {
  await db.query("BEGIN");
  try {
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    await db.query(`INSERT INTO public.company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Adds a company to the catalog as shared, leaving an existing row as it is. */
export async function ensureTenant(orgId: string): Promise<void> {
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await db.query(`INSERT INTO public.tenants (org_id, tier) VALUES ($1, 'shared') ON CONFLICT (org_id) DO NOTHING`, [
        orgId,
      ]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
    await ensureSettingsRow(db, orgId);
  });
}

/** True if the text shows any of Alice's marker rows. */
export function showsAlice(text: string): boolean {
  return text.toLowerCase().includes(ALICE_MARKER.toLowerCase()) || text.includes(ALICE_ORDER_NO);
}

/**
 * Seeds both companies, then plants Alice's marker rows. Planting runs as the
 * owner (the connector may only insert orders), with Alice's company set, the
 * way db/seed.ts writes.
 */
export async function plantCompanies(aliceOrg: string, bobOrg: string): Promise<AliceIds> {
  return withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, aliceOrg)).toMatchObject({ copied: true });
    expect(await copyDemoCompany(db, bobOrg)).toMatchObject({ copied: true });
    await ensureSettingsRow(db, aliceOrg);
    await ensureSettingsRow(db, bobOrg);

    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [aliceOrg]);
      const one = async (sql: string, params: unknown[]) => {
        const { rows } = await db.query<{ id: string }>(sql, params);
        return rows[0]!.id;
      };
      const customerId = await one(
        `INSERT INTO public.customers (org_id, name, email, city)
         VALUES ($1, $2, $3, 'Gilgit') RETURNING customer_id::text AS id`,
        [aliceOrg, ALICE_CUSTOMER, ALICE_EMAIL],
      );
      const categoryId = await one(
        `INSERT INTO public.categories (org_id, name) VALUES ($1, $2) RETURNING category_id::text AS id`,
        [aliceOrg, `${ALICE_MARKER} Machines`],
      );
      const productId = await one(
        `INSERT INTO public.products (org_id, category_id, name, list_price)
         VALUES ($1, $2, $3, 5000) RETURNING product_id::text AS id`,
        [aliceOrg, categoryId, ALICE_PRODUCT],
      );
      const orderId = await one(
        `INSERT INTO public.orders (org_id, order_no, customer_id, order_date)
         VALUES ($1, $2, $3, '2025-06-15') RETURNING order_id::text AS id`,
        [aliceOrg, ALICE_ORDER_NO, customerId],
      );
      await db.query(
        `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 10, 5000)`,
        [aliceOrg, orderId, productId],
      );
      await db.query(
        `INSERT INTO staging.flat_sales
           (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
            product_name, category, unit_price, quantity, line_total)
         VALUES ($1, 9001, $2, '2025-06-15', $3, $4, 'Gilgit', $5, $6, 5000, 10, 50000)`,
        [aliceOrg, ALICE_ORDER_NO, ALICE_CUSTOMER, ALICE_EMAIL, ALICE_PRODUCT, `${ALICE_MARKER} Machines`],
      );
      const spareProductId = await one(
        `SELECT min(product_id)::text AS id FROM public.products WHERE org_id = $1 AND product_id <> $2`,
        [aliceOrg, productId],
      );
      await db.query("COMMIT");
      return { customerId, productId, orderId, spareProductId };
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    }
  });
}
