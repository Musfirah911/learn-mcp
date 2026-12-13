import { beforeAll, describe, expect, inject, it } from "vitest";
import { copyDemoCompany } from "../../db/seed";
import { type Db, withClient } from "../../src/db/client";
import { TenantContextSchema } from "../../src/tenant/context";
import { connectionStringFor } from "../../src/tenant/router";
import { asConnector, withOwnerDb } from "../db";
import { callToolAs, orgIdOf, postRpc } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";
import { setTenant } from "../tenants";

// The tenants catalog and the tenant router, end to end through /mcp.
//
// The test run has two databases: the shared one, and a second standing in
// for an enterprise company's own (HYPERDRIVE_ENTERPRISE_1). The enterprise
// company gets rows in BOTH: its real data in its own database, and a decoy
// under its own org_id in the shared one. Row-level security would happily
// show it the decoy, so only correct routing keeps the decoy out of its answers.

const ENTERPRISE_ONLY = "ZZ-ENTERPRISE-ONLY Traders";
const SHARED_DECOY = "ZZ-SHARED-DECOY Traders";

let enterprise: SignedInUser;
let enterpriseOrg: string;
let shop: SignedInUser;

/** The enterprise test database as its owner (bypasses RLS; only for planting). */
const withEnterpriseOwnerDb = <T>(run: (db: Db) => Promise<T>) => withClient(inject("enterpriseOwnerDatabaseUrl"), run);

/** The enterprise test database as the connector, with a company set; always rolls back. */
const asEnterpriseConnector = <T>(orgId: string, run: (db: Db) => Promise<T>) =>
  withClient(inject("enterpriseConnectorDatabaseUrl"), async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      return await run(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
    }
  });

/** One customer with one recent order, in whichever database `db` is. */
async function plantCustomer(db: Db, orgId: string, name: string, orderNo: string): Promise<void> {
  await db.query("BEGIN");
  try {
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Skardu') RETURNING customer_id::text AS id`,
      [orgId, name, `${orderNo.toLowerCase()}@example.com`],
    );
    const { rows: order } = await db.query<{ id: string }>(
      `INSERT INTO public.orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-30')
       RETURNING order_id::text AS id`,
      [orgId, orderNo, rows[0]!.id],
    );
    await db.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, min(product_id), 1, 10 FROM public.products WHERE org_id = $1`,
      [orgId, order[0]!.id],
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

const orderCount = (db: Db) =>
  db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders`).then((r) => r.rows[0]!.n);

type Orders = { orders: { order_no: string; customer: string }[] };

beforeAll(async () => {
  enterprise = await signInWithOAuth("enterprise-admin@example.com");
  shop = await signInWithOAuth("shared-shop@example.com");
  enterpriseOrg = await orgIdOf(enterprise.userId);
  const shopOrg = await orgIdOf(shop.userId);

  await setTenant(enterpriseOrg, { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_1" });

  await withEnterpriseOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, enterpriseOrg)).toMatchObject({ copied: true });
    await plantCustomer(db, enterpriseOrg, ENTERPRISE_ONLY, "SO-2026-8001");
  });
  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, enterpriseOrg)).toMatchObject({ copied: true });
    await plantCustomer(db, enterpriseOrg, SHARED_DECOY, "SO-2026-8002");
    expect(await copyDemoCompany(db, shopOrg)).toMatchObject({ copied: true });
  });
}, 120_000);

describe("an enterprise company", () => {
  it("reads from its own database, never the shared one", async () => {
    const result = await callToolAs(enterprise.accessToken, "list_orders", { customer: "zz-" });
    expect(result.isError).toBeFalsy();
    const customers = (result.structuredContent as Orders).orders.map((o) => o.customer);
    expect(customers).toEqual([ENTERPRISE_ONLY]);
    expect(JSON.stringify(result)).not.toContain("DECOY");
  });

  it("writes to its own database", async () => {
    const before = {
      own: await asEnterpriseConnector(enterpriseOrg, orderCount),
      shared: await asConnector(enterpriseOrg, orderCount),
    };
    const result = await callToolAs(enterprise.accessToken, "create_order", {
      customer: "accounts@alnoortraders.example",
      items: [{ product: "Cordless Drill 18V", quantity: 1 }],
    });
    expect(result.isError, JSON.stringify(result)).toBeFalsy();
    expect(await asEnterpriseConnector(enterpriseOrg, orderCount)).toBe(before.own + 1);
    expect(await asConnector(enterpriseOrg, orderCount)).toBe(before.shared);
  }, 60_000);
});

describe("a shared company", () => {
  it("still reads from the shared database, and sees no enterprise rows", async () => {
    const all = await callToolAs(shop.accessToken, "list_orders", { limit: 5 });
    expect(all.isError).toBeFalsy();
    expect((all.structuredContent as Orders).orders.length).toBeGreaterThan(0);
    const marked = await callToolAs(shop.accessToken, "list_orders", { customer: "zz-" });
    expect((marked.structuredContent as Orders).orders).toEqual([]);
  });
});

describe("the catalog fails closed", () => {
  it("refuses a company with no catalog row, on the next call with the same token", async () => {
    const user = await signInWithOAuth("not-onboarded@example.com");
    expect((await callToolAs(user.accessToken, "describe_schema")).isError).toBeFalsy();

    await setTenant(await orgIdOf(user.userId), null);
    const { status, body } = await postRpc(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      "describe_schema",
      user.accessToken,
    );
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toMatch(/isn't set up on Stockroom/);
  });

  it("refuses a company whose row names a binding the Worker doesn't know", async () => {
    const user = await signInWithOAuth("unknown-binding@example.com");
    // Passes the database's pattern check, but isn't on the Worker's fixed list.
    await setTenant(await orgIdOf(user.userId), { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_9" });
    const { status, body } = await postRpc(
      "tools/call",
      { name: "describe_schema", arguments: {} },
      "describe_schema",
      user.accessToken,
    );
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toMatch(/can't be reached/);
  });

  it("can't hold a row whose tier and binding disagree", async () => {
    const orgId = await orgIdOf(shop.userId);
    await expect(setTenant(orgId, { tier: "enterprise", dbBinding: "not a binding" })).rejects.toMatchObject({
      code: "23514",
    });
    // The failed write rolled back, so the shop keeps its row.
    expect((await callToolAs(shop.accessToken, "describe_schema")).isError).toBeFalsy();
  });

  it("shows the connector only the caller's own catalog row", async () => {
    const rows = await asConnector(enterpriseOrg, (db) =>
      db.query<{ org_id: string }>(`SELECT org_id FROM public.tenants`).then((r) => r.rows),
    );
    expect(rows).toEqual([{ org_id: enterpriseOrg }]);
    await expect(
      asConnector(enterpriseOrg, (db) =>
        db.query(`UPDATE public.tenants SET tier = 'shared', db_binding = NULL WHERE org_id = $1`, [enterpriseOrg]),
      ),
    ).rejects.toMatchObject({ code: "42501" }); // insufficient_privilege: read only
  });
});

describe("the router on its own", () => {
  const context = (tier: "shared" | "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_1" | null) =>
    TenantContextSchema.parse({ orgId: "o", userId: "u", role: "member", tier, dbBinding, requestId: crypto.randomUUID() });
  const env = { HYPERDRIVE: { connectionString: "shared" }, HYPERDRIVE_ENTERPRISE_1: { connectionString: "dedicated" } };

  it("sends shared to HYPERDRIVE and enterprise to its own binding", () => {
    expect(connectionStringFor(env, context("shared", null))).toBe("shared");
    expect(connectionStringFor(env, context("enterprise", "HYPERDRIVE_ENTERPRISE_1"))).toBe("dedicated");
  });

  it("throws, rather than falling back to the shared database, when the binding isn't deployed", () => {
    expect(() => connectionStringFor({ HYPERDRIVE: env.HYPERDRIVE }, context("enterprise", "HYPERDRIVE_ENTERPRISE_1"))).toThrow(
      /isn't connected to the server/,
    );
  });

  it("can't be given a context whose tier and binding disagree", () => {
    const base = { orgId: "o", userId: "u", role: "member", requestId: crypto.randomUUID() };
    expect(TenantContextSchema.safeParse({ ...base, tier: "enterprise", dbBinding: null }).success).toBe(false);
    expect(TenantContextSchema.safeParse({ ...base, tier: "shared", dbBinding: "HYPERDRIVE_ENTERPRISE_1" }).success).toBe(false);
    expect(TenantContextSchema.safeParse({ ...base, tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_9" }).success).toBe(false);
  });
});

describe("no tool code knows the tier", () => {
  const sources = import.meta.glob(["../../src/tools/*.ts", "../../src/sales/*.ts"], {
    query: "?raw",
    import: "default",
    eager: true,
  }) as Record<string, string>;

  it("found the tool and sales files", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(7);
  });

  it.each(Object.entries(sources))("%s never mentions the tier, a binding or the router", (_file, source) => {
    expect(source).not.toMatch(/\.tier\b|dbBinding|HYPERDRIVE|connectionString|tenant\/router|tenant\/databases/);
  });
});
