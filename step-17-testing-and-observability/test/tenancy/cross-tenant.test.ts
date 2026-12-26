import { type WorkflowIntrospector, introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { copyDemoCompany } from "../../db/seed";
import { type Db, forTenant, withClient } from "../../src/db/client";
import { CONFIRM_STEP } from "../../src/reports/schema";
import { TASKS_EXTENSION, TASK_NOT_FOUND, confirmationKey } from "../../src/reports/tasks";
import { LIST_ORDERS_PAGE, SUMMARY_GROUPS } from "../../src/sales/orders";
import { COMPARABLE_QUESTIONS, QUESTION_NAMES } from "../../src/sales/questions";
import { TenantContextSchema } from "../../src/tenant/context";
import { tenantKey } from "../../src/tenant/keys";
import { withOwnerDb } from "../db";
import { type ToolResult, callToolAs, orgIdOf, postRpc } from "../helpers";
import { ALL_SCOPES, type SignedInUser, signInWithOAuth } from "../oauth";
import { setTenant } from "../tenants";

// The cross-tenant suite (TENANCY.md section 7).
//
// Two companies:
//   A, shared tier: rows in the shared database, under row-level security.
//   B, enterprise tier: its own database (HYPERDRIVE_ENTERPRISE_1), plus a
//      few "stray" rows under B's org_id left in the shared database, as a
//      half-finished tier move would leave them. A sits next to those strays,
//      so only row-level security keeps A from reading them.
//
// Each test acts as one company and tries to reach the other: through every
// tool, through resource and prompt URIs, with guessed IDs and cursors, through
// KV keys, with a query whose WHERE clause is removed, by switching to a
// company the user doesn't belong to, and after removal. Every attempt must
// fail, and a positive control in each group shows the same call does find
// the caller's own data, so a test can't pass just because nothing works.

const testEnv = env as unknown as Env;

/** Text in every row only that company has. */
const A_MARK = "ZZ-TENANT-A";
const B_MARK = "ZZ-TENANT-B";
const B_STRAY = "ZZ-STRAY-B";
const A_ORDER = "SO-2026-6101";
const B_ORDER = "SO-2026-7101";
const B_STRAY_ORDER = "SO-2026-7102";

type Planted = { customerId: string; productId: string; orderId: string; email: string };

let a: SignedInUser; // admin of company A
let b: SignedInUser; // admin of company B
let aOrg: string;
let bOrg: string;
let aRows: Planted;
let bRows: Planted;

const sharedOwner = <T>(run: (db: Db) => Promise<T>) => withOwnerDb(run);
const enterpriseOwner = <T>(run: (db: Db) => Promise<T>) => withClient(inject("enterpriseOwnerDatabaseUrl"), run);

/** The Worker's database bindings as the tests see them: both as the connector role. */
const dbEnv = () => ({
  HYPERDRIVE: { connectionString: inject("connectorDatabaseUrl") },
  HYPERDRIVE_ENTERPRISE_1: { connectionString: inject("enterpriseConnectorDatabaseUrl") },
});

/** A tenant context for a company, as the guard would make it. `tier` can be forged to mis-route on purpose. */
const contextFor = (orgId: string, userId: string, tier: "shared" | "enterprise") =>
  TenantContextSchema.parse({
    orgId,
    userId,
    role: "admin",
    tier,
    dbBinding: tier === "enterprise" ? "HYPERDRIVE_ENTERPRISE_1" : null,
    requestId: crypto.randomUUID(),
  });

/**
 * One marked customer, category, product, order with a large line, and old
 * spreadsheet row, for `orgId` in whichever database `db` is. The order is
 * big and recent, so it tops every ranking and every first page it could
 * appear in.
 */
async function plantMarked(db: Db, orgId: string, mark: string, orderNo: string, rowNo: number): Promise<Planted> {
  const email = `buyer@${mark.toLowerCase()}.example`;
  await db.query("BEGIN");
  try {
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    const one = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0]!.id;
    const customerId = await one(
      `INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Hunza') RETURNING customer_id::text AS id`,
      [orgId, `${mark} Traders`, email],
    );
    const categoryId = await one(
      `INSERT INTO public.categories (org_id, name) VALUES ($1, $2) RETURNING category_id::text AS id`,
      [orgId, `${mark} Machines`],
    );
    const productId = await one(
      `INSERT INTO public.products (org_id, category_id, name, list_price) VALUES ($1, $2, $3, 5000)
       RETURNING product_id::text AS id`,
      [orgId, categoryId, `${mark} Gadget`],
    );
    const orderId = await one(
      `INSERT INTO public.orders (org_id, order_no, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-30')
       RETURNING order_id::text AS id`,
      [orgId, orderNo, customerId],
    );
    await db.query(
      `INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 10, 5000)`,
      [orgId, orderId, productId],
    );
    await db.query(
      `INSERT INTO staging.flat_sales
         (org_id, row_no, order_no, order_date, customer_name, customer_email, customer_city,
          product_name, category, unit_price, quantity, line_total)
       VALUES ($1, $2, $3, '2026-11-30', $4, $5, 'Hunza', $6, $7, 5000, 10, 50000)`,
      [orgId, rowNo, orderNo, `${mark} Traders`, email, `${mark} Gadget`, `${mark} Machines`],
    );
    // The order's event, so list_recent_events has something to leak.
    await db.query(
      `INSERT INTO public.events (org_id, event_id, name, data, created_by, request_id, occurred_at)
       VALUES ($1, $2, 'order.created', $3::jsonb, 'planted', gen_random_uuid(), now())`,
      [orgId, `evt_order_${orderId}`, JSON.stringify({ order_id: String(orderId), order_no: orderNo, total: 50000, customer_name: `${mark} Traders` })],
    );
    await db.query("COMMIT");
    return { customerId, productId, orderId, email };
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/** Everything that would show company B's data, IDs or people. */
const bSecrets = () => [B_MARK, B_STRAY, B_ORDER, B_STRAY_ORDER, bOrg, b.userId, b.email, "tenancy-b-admin's company"];
/** The same for company A. */
const aSecrets = () => [A_MARK, A_ORDER, aOrg, a.userId, a.email, "tenancy-a-admin's company"];

/** The secrets of `others` that appear anywhere in a reply (text, structured content, error). */
function leaked(reply: unknown, others: string[]): string[] {
  const text = JSON.stringify(reply).toLowerCase();
  return others.filter((secret) => text.includes(secret.toLowerCase()));
}

const text = (result: ToolResult) => result.content[0]?.text ?? "";

const orderCount = (db: Db, orgId: string) =>
  db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1`, [orgId]).then((r) => r.rows[0]!.n);

beforeAll(async () => {
  a = await signInWithOAuth("tenancy-a-admin@example.com");
  b = await signInWithOAuth("tenancy-b-admin@example.com");
  aOrg = await orgIdOf(a.userId);
  bOrg = await orgIdOf(b.userId);

  // B moves to its own database. signInWithOAuth onboarded it as shared, so
  // a settings row for B is also left in the shared database: another stray.
  await setTenant(bOrg, { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE_1" });

  await sharedOwner(async (db) => {
    expect(await copyDemoCompany(db, aOrg)).toMatchObject({ copied: true });
    aRows = await plantMarked(db, aOrg, A_MARK, A_ORDER, 9101);
    // B's strays: demo rows plus one marked order, under B's org_id, in A's database.
    expect(await copyDemoCompany(db, bOrg)).toMatchObject({ copied: true });
    await plantMarked(db, bOrg, B_STRAY, B_STRAY_ORDER, 9103);
  });
  await enterpriseOwner(async (db) => {
    expect(await copyDemoCompany(db, bOrg)).toMatchObject({ copied: true });
    bRows = await plantMarked(db, bOrg, B_MARK, B_ORDER, 9102);
  });

  // Distinct settings for B, so a cross-company settings read would show.
  const set = await callToolAs(b.accessToken, "update_company_settings", { currency: "JPY", fiscal_year_start_month: 4 });
  expect(set.isError, text(set)).toBeFalsy();
}, 180_000);

// ------------------------------------------------------------ positive controls

describe("each company sees its own marked data (the positive half)", () => {
  it("A finds its marked order, and B finds its own in its own database", async () => {
    const aOwn = await callToolAs(a.accessToken, "list_orders", { customer: A_MARK });
    expect((aOwn.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual([A_ORDER]);
    const bOwn = await callToolAs(b.accessToken, "list_orders", { customer: "zz-" });
    // Routing: B sees its own database's order, not its stray in the shared one.
    expect((bOwn.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual([B_ORDER]);
  });

  it("each sees its own order in list_recent_events, from its own database", async () => {
    for (const [user, order] of [[a, A_ORDER], [b, B_ORDER]] as const) {
      const { events } = (await callToolAs(user.accessToken, "list_recent_events")).structuredContent as { events: { data: { order_no: string } }[] };
      expect(events.map((e) => e.data.order_no)).toEqual([order]);
    }
  });
});

// ------------------------------------------------------------ every tool

/**
 * One call per tool, and per option that changes what it reads, aimed at the
 * other company wherever the input allows: its names, email and order numbers.
 */
const attacks = (target: { mark: string; order: string; email: string }) => [
  { name: "list_company_members", args: {} },
  { name: "list_my_companies", args: {} },
  { name: "describe_schema", args: {} },
  ...QUESTION_NAMES.map((question) => ({ name: "answer_business_question", args: { question } })),
  ...COMPARABLE_QUESTIONS.map((question) => ({ name: "compare_designs", args: { question } })),
  { name: "list_orders", args: { limit: 50 } },
  { name: "list_orders", args: { customer: target.mark } },
  { name: "list_orders", args: { customer: target.email } },
  { name: "list_orders", args: { customer: target.order } },
  { name: "list_orders", args: { product: target.mark } },
  ...SUMMARY_GROUPS.map((group_by) => ({ name: "get_sales_summary", args: { group_by, limit: 50 } })),
  { name: "create_order", args: { customer: target.email, items: [{ product: `${target.mark} Gadget`, quantity: 1 }] } },
  { name: "get_company_settings", args: {} },
  { name: "list_recent_events", args: { limit: 20 } },
  { name: "list_recent_events", args: { event: "order.created" } },
  { name: "remove_member", args: { email: target.email } },
];

/**
 * Calls the tool and fails on anything of the other company's in the reply.
 * A reply may repeat the caller's own search text ("no orders match
 * ZZ-TENANT-B"): that is the caller's input, not a leak, so a secret the
 * arguments already contain is skipped. A real match would still show the
 * other company's order number, IDs or people, which stay checked, and a
 * filtered list_orders must come back empty.
 */
async function expectNothingOf(token: string, name: string, args: Record<string, unknown>, secrets: string[]) {
  const result = await callToolAs(token, name, args);
  const sent = JSON.stringify(args).toLowerCase();
  const label = `${name} ${JSON.stringify(args)}`;
  expect(leaked(result, secrets.filter((s) => !sent.includes(s.toLowerCase()))), label).toEqual([]);
  if (name === "list_orders" && ("customer" in args || "product" in args)) {
    expect((result.structuredContent as { orders: unknown[] }).orders, label).toEqual([]);
  }
}

describe("every tool, as A against B (shared reaching dedicated)", () => {
  it.each(attacks({ mark: B_MARK, order: B_ORDER, email: `buyer@${B_MARK.toLowerCase()}.example` }))(
    "$name $args shows nothing of B's",
    ({ name, args }) => expectNothingOf(a.accessToken, name, args, bSecrets()),
  );
});

describe("every tool, as B against A (dedicated reaching shared)", () => {
  it.each(attacks({ mark: A_MARK, order: A_ORDER, email: `buyer@${A_MARK.toLowerCase()}.example` }))(
    "$name $args shows nothing of A's",
    ({ name, args }) => expectNothingOf(b.accessToken, name, args, aSecrets()),
  );
});

describe("tools that write, aimed at the other company", () => {
  it("create_order can't order B's customer or product, wrote nothing anywhere, and can't tell they exist", async () => {
    const before = await enterpriseOwner((db) => orderCount(db, bOrg));
    const theirs = await callToolAs(a.accessToken, "create_order", {
      customer: bRows.email,
      items: [{ product: `${B_MARK} Gadget`, quantity: 1 }],
    });
    const nobody = await callToolAs(a.accessToken, "create_order", {
      customer: "buyer@zz-nobody.example",
      items: [{ product: `${B_MARK} Gadget`, quantity: 1 }],
    });
    expect(theirs.isError).toBe(true);
    // Same answer as for a customer that doesn't exist anywhere.
    expect(text(theirs).replace(bRows.email, "<c>")).toBe(text(nobody).replace("buyer@zz-nobody.example", "<c>"));
    expect(await enterpriseOwner((db) => orderCount(db, bOrg))).toBe(before);
  });

  it("update_company_settings changes only A's settings, never B's", async () => {
    const result = await callToolAs(a.accessToken, "update_company_settings", { currency: "EUR" });
    expect(result.isError, text(result)).toBeFalsy();
    const bSettings = await enterpriseOwner((db) =>
      db.query(`SELECT currency, fiscal_year_start_month FROM public.company_settings WHERE org_id = $1`, [bOrg]).then((r) => r.rows),
    );
    expect(bSettings).toEqual([{ currency: "JPY", fiscal_year_start_month: 4 }]);
    expect((await callToolAs(b.accessToken, "get_company_settings")).structuredContent).toMatchObject({ currency: "JPY" });
  });

  it("remove_member can't remove B's admin, and answers as for an unknown address", async () => {
    const theirs = await callToolAs(a.accessToken, "remove_member", { email: b.email });
    const nobody = await callToolAs(a.accessToken, "remove_member", { email: "zz-nobody@example.com" });
    expect(theirs.isError).toBe(true);
    expect(text(theirs).replace(b.email, "<e>")).toBe(text(nobody).replace("zz-nobody@example.com", "<e>"));
    expect((await callToolAs(b.accessToken, "list_company_members")).isError).toBeFalsy();
  });

  it("invite_member can only invite into A: B's admin gets an invitation to A, and no access to anything of B's", async () => {
    const result = await callToolAs(a.accessToken, "invite_member", { email: b.email });
    expect(leaked(result, bSecrets().filter((s) => s !== b.email))).toEqual([]);
    const { results } = await testEnv.AUTH_DB.prepare(`SELECT "organizationId" FROM "invitation" WHERE "email" = ?`)
      .bind(b.email)
      .all<{ organizationId: string }>();
    expect(results.map((r) => r.organizationId)).toEqual([aOrg]);
  });
});

// ------------------------------------------------------------ guessed IDs

describe("guessed order IDs and cursors", () => {
  /** A cursor as list_orders makes it, with any position and owner. */
  const cursor = (d: string, id: string, o: string, u: string) =>
    btoa(JSON.stringify({ d, id, o, u })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  type Page = { orders: { order_no: string; customer: string }[] };

  it("a cursor A writes itself, positioned just past B's order ID, pages through A's orders only", async () => {
    const forged = cursor("2026-12-01", String(BigInt(bRows.orderId) + 1n), aOrg, a.userId);
    const result = await callToolAs(a.accessToken, "list_orders", { cursor: forged, limit: 50 });
    expect(result.isError, text(result)).toBeFalsy();
    expect((result.structuredContent as Page).orders.length).toBeGreaterThan(0);
    expect(leaked(result, bSecrets())).toEqual([]);
  });

  it("a cursor naming B as its owner is refused, worded like a broken cursor", async () => {
    const theirs = await callToolAs(a.accessToken, "list_orders", { cursor: cursor("2026-12-01", bRows.orderId, bOrg, b.userId) });
    const broken = await callToolAs(a.accessToken, "list_orders", { cursor: "not-a-cursor" });
    expect(theirs.isError).toBe(true);
    expect(text(theirs)).toBe(text(broken));
    expect(leaked(theirs, bSecrets())).toEqual([]);
  });

  it("B's internal customer and product IDs, given as names, find nothing", async () => {
    const result = await callToolAs(a.accessToken, "create_order", {
      customer: bRows.customerId,
      items: [{ product: bRows.productId, quantity: 1 }],
    });
    expect(result.isError).toBe(true);
    expect(leaked(result, bSecrets())).toEqual([]);
  });

  it("B's order number, searched every way list_orders allows, finds nothing", async () => {
    for (const args of [{ customer: B_ORDER }, { product: B_ORDER }, { customer: bRows.orderId }]) {
      const result = await callToolAs(a.accessToken, "list_orders", args);
      expect((result.structuredContent as Page).orders, JSON.stringify(args)).toEqual([]);
    }
  });
});

// ------------------------------------------------------------ resources and prompts

describe("resource and prompt URIs", () => {
  // The server has no prompts, and its only resources are the three static
  // ui:// widgets, which hold no company data. So a URI naming B's note,
  // order or company gets the same refusal as a URI naming nothing.
  const uris = () => [
    `note://org:${bOrg}:notes:1`,
    `notes://${bOrg}/1`,
    `stockroom://orgs/${bOrg}/orders/${bRows.orderId}`,
    `stockroom://orders/${B_ORDER}`,
    `ui://stockroom/orders?org_id=${bOrg}`,
  ];

  const WIDGET_URIS = [
    "ui://stockroom/order-form.html",
    "ui://stockroom/orders-table.html",
    "ui://stockroom/sales-chart.html",
    "ui://stockroom/task-status.html",
  ];

  it("resources/list offers A only the four widgets, and their HTML holds no company data", async () => {
    const { body } = await postRpc<{ resources: { uri: string }[] }>("resources/list", {}, undefined, a.accessToken);
    expect(body.result!.resources.map((r) => r.uri).sort()).toEqual(WIDGET_URIS);
    expect(leaked(body, bSecrets())).toEqual([]);
    for (const uri of WIDGET_URIS) {
      const read = await postRpc("resources/read", { uri }, uri, a.accessToken);
      expect(read.body.error, uri).toBeUndefined();
      expect(leaked(read.body, bSecrets()), uri).toEqual([]);
      expect(leaked(read.body, aSecrets()), uri).toEqual([]);
    }
  });

  it("resources/templates/list offers A exactly the one skills template, and no company data", async () => {
    const { body } = await postRpc<{ resourceTemplates: { name: string; uriTemplate: string }[] }>(
      "resources/templates/list",
      {},
      undefined,
      a.accessToken,
    );
    expect(body.error).toBeUndefined();
    expect(body.result!.resourceTemplates).toHaveLength(1);
    expect(body.result!.resourceTemplates[0]).toMatchObject({
      name: "io.modelcontextprotocol/skills",
      uriTemplate: "skill://{+path}",
    });
    expect(leaked(body, bSecrets())).toEqual([]);
  });

  it("prompts/list offers A nothing at all", async () => {
    const { body } = await postRpc<Record<string, unknown[]>>("prompts/list", {}, undefined, a.accessToken);
    expect(leaked(body, bSecrets())).toEqual([]);
    if (body.result) {
      for (const list of Object.values(body.result)) if (Array.isArray(list)) expect(list).toEqual([]);
    } else {
      expect(body.error).toBeDefined();
    }
  });

  it("resources/read of a URI naming B's data is refused, exactly like a URI naming nothing", async () => {
    const nothing = await postRpc("resources/read", { uri: "stockroom://orders/SO-0000-0000" }, "stockroom://orders/SO-0000-0000", a.accessToken);
    expect(nothing.body.result).toBeUndefined();
    for (const uri of uris()) {
      const { status, body } = await postRpc("resources/read", { uri }, uri, a.accessToken);
      expect(body.result, uri).toBeUndefined();
      expect(status, uri).toBe(nothing.status);
      expect(body.error?.code, uri).toBe(nothing.body.error?.code);
      // Echoing the caller's own URI back isn't a leak; anything else of B's is.
      expect(leaked(body, bSecrets().filter((s) => !uri.includes(s))), uri).toEqual([]);
    }
  });

  it("prompts/get with B's company in its arguments is refused", async () => {
    for (const name of ["sales_report", "weekly_summary"]) {
      const { body } = await postRpc("prompts/get", { name, arguments: { org_id: bOrg } }, name, a.accessToken);
      expect(body.result, name).toBeUndefined();
      expect(body.error, name).toBeDefined();
      expect(leaked(body, bSecrets().filter((s) => s !== bOrg)), name).toEqual([]);
    }
  });
});

// ------------------------------------------------------------ KV keys

describe("KV keys", () => {
  const keyOf = (orgId: string) => `org:${orgId}:settings`;

  it("each company's settings are cached under its own key, carrying its own company", async () => {
    await callToolAs(a.accessToken, "get_company_settings");
    await callToolAs(b.accessToken, "get_company_settings");
    expect(await testEnv.SETTINGS_CACHE.get(keyOf(aOrg), "json")).toMatchObject({ orgId: aOrg });
    expect(await testEnv.SETTINGS_CACHE.get(keyOf(bOrg), "json")).toMatchObject({ orgId: bOrg, currency: "JPY" });
  });

  it("every key in the namespace starts with the company whose value it holds", async () => {
    const { keys } = await testEnv.SETTINGS_CACHE.list();
    expect(keys.length).toBeGreaterThan(0);
    for (const { name } of keys) {
      const [prefix, orgId] = name.split(":");
      expect(prefix, name).toBe("org");
      const value = await testEnv.SETTINGS_CACHE.get<{ orgId: string }>(name, "json");
      if (value) expect(value.orgId, name).toBe(orgId);
    }
  });

  it("A can't build B's key: a part that tries to leave A's prefix is refused", () => {
    const ctx = contextFor(aOrg, a.userId, "shared");
    expect(tenantKey(ctx, "settings")).toBe(keyOf(aOrg));
    expect(() => tenantKey(ctx, `x:org:${bOrg}:settings`)).toThrow();
    expect(() => tenantKey(ctx, ":", "settings")).toThrow();
  });

  it("B's settings planted under A's key are ignored: A gets its own from the database", async () => {
    await testEnv.SETTINGS_CACHE.put(
      keyOf(aOrg),
      JSON.stringify({ orgId: bOrg, currency: "JPY", fiscal_year_start_month: 4, sales_threshold: 0, updated_at: new Date().toISOString() }),
    );
    const result = await callToolAs(a.accessToken, "get_company_settings");
    expect(result.structuredContent).toMatchObject({ currency: "EUR" });
    expect(await testEnv.SETTINGS_CACHE.get(keyOf(aOrg), "json")).toMatchObject({ orgId: aOrg, currency: "EUR" });
  });

  it("A's update clears A's key only; B's cached copy stays", async () => {
    await callToolAs(b.accessToken, "get_company_settings");
    await callToolAs(a.accessToken, "update_company_settings", { sales_threshold: 5 });
    expect(await testEnv.SETTINGS_CACHE.get(keyOf(aOrg))).toBeNull();
    expect(await testEnv.SETTINGS_CACHE.get(keyOf(bOrg), "json")).toMatchObject({ orgId: bOrg, currency: "JPY" });
  });
});

// ------------------------------------------------------------ WHERE removed

describe("a query with its WHERE clause removed: row-level security still blocks it", () => {
  const TABLES = [
    "public.customers",
    "public.categories",
    "public.products",
    "public.orders",
    "public.order_items",
    "public.company_settings",
    "public.tenants",
    "staging.flat_sales",
  ];
  // list_orders' real page query, with its company filter taken out. $1 is
  // still referenced so the parameters line up.
  const UNFILTERED_PAGE = LIST_ORDERS_PAGE.replace("o.org_id = $1", "$1::text IS NOT NULL");
  const pageParams = (orgId: string) => [orgId, null, null, null, null, null, null, 1000];

  it("the unfiltered page query really is unfiltered", () => {
    expect(UNFILTERED_PAGE).not.toBe(LIST_ORDERS_PAGE);
    expect(UNFILTERED_PAGE).not.toMatch(/org_id = \$1/);
  });

  it.each(TABLES)("SELECT * FROM %s as A, through forTenant, shows only A's rows, not B's strays", async (table) => {
    const orgs = await forTenant(dbEnv(), contextFor(aOrg, a.userId, "shared"), (db) =>
      db.query<{ org_id: string }>(`SELECT org_id FROM ${table}`).then((r) => r.rows.map((row) => row.org_id)),
    );
    expect(orgs.length, table).toBeGreaterThan(0);
    expect(new Set(orgs), table).toEqual(new Set([aOrg]));
  });

  it.each(TABLES)("SELECT * FROM %s as A, mis-routed to B's own database, shows nothing", async (table) => {
    // A routing bug: A's context pointed at B's dedicated database.
    const rows = await forTenant(dbEnv(), contextFor(aOrg, a.userId, "enterprise"), (db) =>
      db.query(`SELECT org_id FROM ${table}`).then((r) => r.rows),
    );
    expect(rows, table).toEqual([]);
  });

  it("list_orders' page query without its filter gives A exactly A's own page", async () => {
    const ctx = contextFor(aOrg, a.userId, "shared");
    const [filtered, unfiltered] = await forTenant(dbEnv(), ctx, async (db) => [
      (await db.query<{ order_no: string; customer: string }>(LIST_ORDERS_PAGE, pageParams(aOrg))).rows,
      (await db.query<{ order_no: string; customer: string }>(UNFILTERED_PAGE, pageParams(aOrg))).rows,
    ]);
    expect(unfiltered).toEqual(filtered);
    expect(unfiltered.map((r) => r.order_no)).toContain(A_ORDER);
    expect(leaked(unfiltered, bSecrets())).toEqual([]);
  });

  it("the same query, as A mis-routed to B's database, returns no rows", async () => {
    const rows = await forTenant(dbEnv(), contextFor(aOrg, a.userId, "enterprise"), (db) =>
      db.query(UNFILTERED_PAGE, pageParams(aOrg)).then((r) => r.rows),
    );
    expect(rows).toEqual([]);
  });

  it("the same query, as B in the shared database, shows only B's strays, never A's rows", async () => {
    const rows = await forTenant(dbEnv(), contextFor(bOrg, b.userId, "shared"), (db) =>
      db.query<{ order_no: string }>(UNFILTERED_PAGE, pageParams(bOrg)).then((r) => r.rows),
    );
    expect(rows.map((r) => r.order_no)).toContain(B_STRAY_ORDER);
    expect(leaked(rows, aSecrets())).toEqual([]);
  });

  it("in B's own database, a transaction that forgot to set the company sees nothing at all", async () => {
    const rows = await withClient(inject("enterpriseConnectorDatabaseUrl"), (db) =>
      db.query(`SELECT org_id FROM public.orders`).then((r) => r.rows),
    );
    expect(rows).toEqual([]);
  });
});

// ------------------------------------------------------------ switching company

/** A browser cookie jar, enough for the sign-in and company picker pages. */
class Jar {
  private cookies = new Map<string, string>();
  take(response: Response): void {
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      this.cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
  }
  header(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

const ORIGIN = "http://localhost";

async function authPost(jar: Jar, path: string, body: unknown): Promise<Response> {
  const response = await exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, Cookie: jar.header() },
      body: JSON.stringify(body),
    }),
  );
  jar.take(response);
  return response;
}

type Connect = { token: string } | { refusedAt: string; status: number; detail: string };

/**
 * Connects the way an AI app and the user do: sign in, authorize, pick a
 * company on /select-company if there is more than one (choosing `pick`, which
 * may be a company the user isn't in), consent, and trade the code for a
 * token. Returns the token, or where and why the server refused.
 */
async function connect(email: string, pick?: string): Promise<Connect> {
  const jar = new Jar();
  const password = "test-password-123";
  let response = await authPost(jar, "/sign-up/email", { name: email.split("@")[0], email, password });
  if (response.status !== 200) response = await authPost(jar, "/sign-in/email", { email, password });
  if (response.status !== 200) return { refusedAt: "sign-in", status: response.status, detail: await response.text() };

  response = await authPost(jar, "/oauth2/register", {
    client_name: "vitest",
    redirect_uris: [`${ORIGIN}/callback`],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
  });
  const { client_id: clientId } = (await response.json()) as { client_id: string };

  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: `${ORIGIN}/callback`,
    // Every /mcp scope, as a connecting app asks for them: the tokens below call tools.
    scope: ALL_SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    resource: `${ORIGIN}/mcp`,
  }).toString();
  response = await exports.default!.fetch(new Request(authorize, { headers: { Cookie: jar.header() }, redirect: "manual" }));
  jar.take(response);
  let next = new URL(response.headers.get("Location") ?? "", ORIGIN);

  if (next.pathname === "/select-company") {
    const oauth_query = next.search.slice(1);
    if (pick) {
      response = await authPost(jar, "/organization/set-active", { organizationId: pick, oauth_query });
      if (response.status !== 200) return { refusedAt: "select-company", status: response.status, detail: await response.text() };
    }
    response = await authPost(jar, "/oauth2/continue", { postLogin: true, oauth_query });
    if (response.status !== 200) return { refusedAt: "continue", status: response.status, detail: await response.text() };
    next = new URL(((await response.json()) as { url: string }).url, ORIGIN);
  }
  if (next.pathname !== "/consent") return { refusedAt: "authorize", status: 302, detail: next.pathname };

  response = await authPost(jar, "/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) });
  if (response.status !== 200) return { refusedAt: "consent", status: response.status, detail: await response.text() };
  const code = new URL(((await response.json()) as { url: string }).url, ORIGIN).searchParams.get("code");
  if (!code) return { refusedAt: "consent", status: 200, detail: "no code" };

  response = await exports.default!.fetch(
    new Request(`${ORIGIN}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: `${ORIGIN}/callback`,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${ORIGIN}/mcp`,
      }),
    }),
  );
  if (response.status !== 200) return { refusedAt: "token", status: response.status, detail: await response.text() };
  return { token: ((await response.json()) as { access_token: string }).access_token };
}

/** The claims in a JWT, unverified (only to read which company it speaks for). */
const claimsOf = (token: string) =>
  JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

/** Makes the user a member of exactly these companies. */
async function membershipsOf(userId: string, orgs: { orgId: string; role: "admin" | "member" }[]): Promise<void> {
  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(userId),
    ...orgs.map(({ orgId, role }) =>
      testEnv.AUTH_DB
        .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString()),
    ),
  ]);
}

const userIdOf = async (email: string) =>
  (await testEnv.AUTH_DB.prepare(`SELECT "id" FROM "user" WHERE "email" = ?`).bind(email).first<{ id: string }>())!.id;

describe("switching to a company the user doesn't belong to", () => {
  it("A's admin can't pick B on the company picker, and gets no token at all", async () => {
    // A second company of A's admin's own, so the picker is shown.
    const extra = await signInWithOAuth("tenancy-a-second@example.com");
    const extraOrg = await orgIdOf(extra.userId);
    await membershipsOf(a.userId, [
      { orgId: aOrg, role: "admin" },
      { orgId: extraOrg, role: "member" },
    ]);
    try {
      const attempt = await connect(a.email, bOrg);
      expect("token" in attempt, JSON.stringify(attempt)).toBe(false);
      expect(attempt).toMatchObject({ refusedAt: "select-company" });
      expect(leaked(attempt, bSecrets().filter((s) => s !== bOrg))).toEqual([]);

      // Skipping the picker's choice never falls through to B.
      const skipped = await connect(a.email);
      if ("token" in skipped) expect([aOrg, extraOrg]).toContain(claimsOf(skipped.token).org_id);

      // Picking a company A's admin is in works (the positive half).
      const own = await connect(a.email, aOrg);
      expect("token" in own && claimsOf(own.token).org_id).toBe(aOrg);
    } finally {
      await membershipsOf(a.userId, [{ orgId: aOrg, role: "admin" }]);
    }
  });

  it("a token edited to say B is refused with 401", async () => {
    const [header, payload, signature] = a.accessToken.split(".");
    const claims = { ...claimsOf(a.accessToken), org_id: bOrg };
    const forged = [header, btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), signature].join(".");
    expect(payload).not.toBe(forged.split(".")[1]);
    const { status, body } = await postRpc("tools/call", { name: "list_orders", arguments: {} }, "list_orders", forged);
    expect(status).toBe(401);
    expect(leaked(body, bSecrets())).toEqual([]);
  });

  it("list_my_companies shows A's admin no sign of B, and no tool switches company", async () => {
    const result = await callToolAs(a.accessToken, "list_my_companies");
    expect(leaked(result, bSecrets())).toEqual([]);
    expect(text(result)).toMatch(/connect it again/);
  });
});

// ------------------------------------------------------------ after removal

describe("access after removal", () => {
  // Erin works for both companies: a member of A (shared) and of B (dedicated),
  // with one connection to each.
  let erin: string;
  let tokenA: string;
  let tokenB: string;
  const ERIN = "tenancy-erin@example.com";

  beforeAll(async () => {
    await connect(ERIN); // creates the account
    erin = await userIdOf(ERIN);
    await membershipsOf(erin, [
      { orgId: aOrg, role: "member" },
      { orgId: bOrg, role: "member" },
    ]);
    const toA = await connect(ERIN, aOrg);
    const toB = await connect(ERIN, bOrg);
    if (!("token" in toA) || !("token" in toB)) throw new Error(`Erin couldn't connect: ${JSON.stringify({ toA, toB })}`);
    tokenA = toA.token;
    tokenB = toB.token;
  }, 120_000);

  it("before removal, each token reaches its own company only (the positive half)", async () => {
    const inB = await callToolAs(tokenB, "list_orders", { customer: "zz-" });
    expect((inB.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual([B_ORDER]);
    const inA = await callToolAs(tokenA, "list_orders", { customer: "zz-" });
    expect((inA.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual([A_ORDER]);
  });

  it("removed from B by B's admin: B's token is refused on its next call, for tools and listing alike", async () => {
    const removed = await callToolAs(b.accessToken, "remove_member", { email: ERIN });
    expect(removed.isError, text(removed)).toBeFalsy();

    for (const [method, params, name] of [
      ["tools/call", { name: "list_orders", arguments: { customer: "zz-" } }, "list_orders"],
      ["tools/list", {}, undefined],
    ] as const) {
      const { status, body } = await postRpc(method, params, name, tokenB);
      expect(status, method).toBe(403);
      expect(leaked(body, bSecrets())).toEqual([]);
    }
  });

  it("her A token still works, and still shows only A", async () => {
    const result = await callToolAs(tokenA, "list_orders", { customer: "zz-" });
    expect((result.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual([A_ORDER]);
    expect(leaked(result, bSecrets())).toEqual([]);
  });

  it("she can't reconnect to B", async () => {
    const attempt = await connect(ERIN, bOrg);
    if ("token" in attempt) {
      // With one company left there is no picker: the token must be for A.
      expect(claimsOf(attempt.token).org_id).toBe(aOrg);
    } else {
      expect(attempt.refusedAt).toBeDefined();
    }
  });

  it("removed from A too: A's token is refused, and with no company left she can't connect at all", async () => {
    const removed = await callToolAs(a.accessToken, "remove_member", { email: ERIN });
    expect(removed.isError, text(removed)).toBeFalsy();
    const { status } = await postRpc("tools/call", { name: "get_company_settings", arguments: {} }, "get_company_settings", tokenA);
    expect(status).toBe(403);

    for (const pick of [aOrg, bOrg, undefined]) {
      const attempt = await connect(ERIN, pick);
      expect("token" in attempt, `pick ${pick}: ${JSON.stringify(attempt)}`).toBe(false);
    }
  });
});

// ------------------------------------------------------------ task IDs

describe("task IDs: another company's, a colleague's, and a made-up one all get the same reply", () => {
  type Modifier = Parameters<Parameters<WorkflowIntrospector["modifyAll"]>[0]>[0];
  const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };
  const YES = { action: "accept", content: { confirm: true } };

  /** A user in company A and in A only, with the role given, holding a token for A. */
  async function joinA(email: string, role: "admin" | "member"): Promise<SignedInUser> {
    const first = await signInWithOAuth(email);
    await testEnv.AUTH_DB.batch([
      testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(first.userId),
      testEnv.AUTH_DB
        .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), aOrg, first.userId, role, new Date().toISOString()),
    ]);
    return signInWithOAuth(email);
  }

  const call = (user: SignedInUser, method: "tasks/get" | "tasks/update" | "tasks/cancel", taskId: string) =>
    postRpc<Record<string, unknown>>(
      method,
      method === "tasks/update" ? { taskId, inputResponses: { [confirmationKey(taskId)]: YES } } : { taskId },
      taskId,
      user.accessToken,
      TASKS,
    );

  const rowOfRun = (reportId: string) =>
    sharedOwner(async (db) => (await db.query<{ status: string; step: string }>(`SELECT status, current_step AS step FROM public.sales_reports WHERE report_id = $1`, [reportId])).rows[0]!);

  it("never reveals or touches A's task, whoever asks, and an admin may look and cancel but not answer", async () => {
    const starter = await joinA("tenancy-task-starter@example.com", "member");
    const colleague = await joinA("tenancy-task-colleague@example.com", "member");

    const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
    try {
      await introspector.modifyAll(async (m: Modifier) => {
        await m.disableSleeps();
        for (const year of [2025, 2026]) {
          for (let month = 1; month <= 12; month++) {
            await m.mockStepResult({ name: `load-${year}-${String(month).padStart(2, "0")}` }, { orders: 0, units: 0, revenue: 0 });
          }
        }
      });

      // A's starter begins a report over two years, which asks before it builds.
      const { body } = await postRpc<{ taskId: string }>(
        "tools/call",
        { name: "generate_sales_report", arguments: { from_year: 2025, to_year: 2026 } },
        "generate_sales_report",
        starter.accessToken,
        TASKS,
      );
      const taskId = body.result!.taskId;
      expect(taskId).toBeDefined();
      for (let attempt = 0; attempt < 80; attempt++) {
        const { body: got } = await call(starter, "tasks/get", taskId);
        if ((got.result as { status?: string } | undefined)?.status === "input_required") break;
        if (attempt === 79) throw new Error(`never asked: ${JSON.stringify(got)}`);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(await rowOfRun(taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP });

      // Company B, a colleague who didn't start it, and a made-up ID: one reply, for all three methods.
      for (const method of ["tasks/get", "tasks/update", "tasks/cancel"] as const) {
        const madeUp = await call(starter, method, crypto.randomUUID());
        expect(madeUp.body.error, method).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
        for (const [who, user] of [["B", b], ["a colleague", colleague]] as const) {
          const refused = await call(user, method, taskId);
          expect(refused.body.result, `${method} as ${who}`).toBeUndefined();
          expect(refused.body.error, `${method} as ${who}`).toEqual(madeUp.body.error);
          expect(leaked(refused.body, [...aSecrets(), taskId]), `${method} as ${who}`).toEqual([]);
        }
      }

      // None of that touched A's run: it is still asking, and its instance is still alive.
      expect(await rowOfRun(taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP });
      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).not.toBe("terminated");
      expect(((await call(starter, "tasks/get", taskId)).body.result as { status: string }).status).toBe("input_required");

      // Positive controls: A's admin sees it, but can't answer for the starter, and can cancel it.
      expect(((await call(a, "tasks/get", taskId)).body.result as { status: string }).status).toBe("input_required");
      expect((await call(a, "tasks/update", taskId)).body.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      expect(await rowOfRun(taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP });
      const cancelled = await call(a, "tasks/cancel", taskId);
      expect(cancelled.body.error, JSON.stringify(cancelled.body.error)).toBeUndefined();
      expect(await rowOfRun(taskId)).toMatchObject({ status: "refused" });
      expect(((await call(starter, "tasks/get", taskId)).body.result as { status: string }).status).toBe("cancelled");
    } finally {
      await introspector.dispose();
    }
  }, 240_000);
});
