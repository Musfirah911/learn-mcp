import { beforeAll, describe, expect, inject, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { forTenant } from "../src/db/client";
import { type CreatedOrder, createOrder } from "../src/sales/create-order";
import { TenantContextSchema } from "../src/tenant/context";
import { tenantEnvelope } from "../src/tenant/keys";
import { asConnector, withOwnerDb } from "./db";
import { CAN_SHOW_FORMS, callToolAs, orgIdOf, postRpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// create_order through /mcp with a real token. The Worker writes as
// stockroom_connector inside forTenant, so row-level security's WITH CHECK
// applies to every insert here. Rows are read back as the connector too.

let user: SignedInUser;
let orgId: string;
let stranger: SignedInUser;

type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: CreatedOrder };

const create = async (args: Record<string, unknown>, who = user): Promise<Result> =>
  (await callToolAs(who.accessToken, "create_order", args)) as Result;

const errorText = (result: Result) => {
  expect(result.isError, JSON.stringify(result)).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return result.content[0]!.text;
};

/** How many orders a company has, counted as the connector under RLS. */
const orderCount = (org: string) =>
  asConnector(org, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders`)).rows[0]!.n);

const AL_NOOR = "accounts@alnoortraders.example";

beforeAll(async () => {
  user = await signInWithOAuth("create-order@example.com");
  stranger = await signInWithOAuth("other-company@example.com");
  orgId = await orgIdOf(user.userId);
  const strangerOrg = await orgIdOf(stranger.userId);

  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true });
    // A customer and a product that exist only in the other company.
    await db.query(
      `INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'Quetta Wholesale', 'buyer@quettawholesale.example', 'Quetta')`,
      [strangerOrg],
    );
    await db.query(`INSERT INTO public.categories (org_id, name) VALUES ($1, 'Garden')`, [strangerOrg]);
    await db.query(
      `INSERT INTO public.products (org_id, category_id, name, list_price)
       SELECT $1, category_id, 'Garden Hose 20 m', 21.00 FROM public.categories WHERE org_id = $1 AND name = 'Garden'`,
      [strangerOrg],
    );
  });
});

describe("create_order saves an order", () => {
  it("inserts the order and its lines, charging today's catalog prices", async () => {
    const before = await orderCount(orgId);
    const result = await create({
      customer: AL_NOOR,
      items: [
        { product: "Cordless Drill 18V", quantity: 2 },
        { product: "tape measure 5 M", quantity: 3 }, // case doesn't matter
      ],
      order_date: "2025-12-31",
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const order = result.structuredContent!;

    // The drill's list price is 94.00 since July 2025; the order copies it.
    expect(order).toEqual({
      order_no: "SO-2025-0306",
      order_date: "2025-12-31",
      customer: "Al-Noor Traders",
      lines: [
        { product: "Cordless Drill 18V", quantity: 2, unit_price: 94, line_total: 188 },
        { product: "Tape Measure 5 m", quantity: 3, unit_price: 6.9, line_total: 20.7 },
      ],
      total: 208.7,
      untrusted_text_notice: expect.any(String),
    });
    expect(result.content[0]!.text).toMatch(/^Created SO-2025-0306 for "Al-Noor Traders" on 2025-12-31, total 208\.70 USD/);

    // Read it back as the connector: one header, two lines, prices from the catalog.
    expect(await orderCount(orgId)).toBe(before + 1);
    const saved = await asConnector(orgId, async (db) =>
      (
        await db.query(
          `SELECT o.org_id, cu.email, p.name, i.quantity, i.unit_price::float8 AS unit_price, p.list_price::float8 AS list_price
           FROM public.orders o
           JOIN public.customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
           JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
           WHERE o.order_no = 'SO-2025-0306' ORDER BY p.name`,
        )
      ).rows,
    );
    expect(saved).toEqual([
      { org_id: orgId, email: AL_NOOR, name: "Cordless Drill 18V", quantity: 2, unit_price: 94, list_price: 94 },
      { org_id: orgId, email: AL_NOOR, name: "Tape Measure 5 m", quantity: 3, unit_price: 6.9, list_price: 6.9 },
    ]);
  }, 60_000);

  it("keeps the price an order was charged when the list price changes later", async () => {
    await withOwnerDb((db) =>
      db.query(`UPDATE public.products SET list_price = 99.00 WHERE org_id = $1 AND name = 'Cordless Drill 18V'`, [orgId]),
    );
    const later = await create({ customer: "Metro DIY", items: [{ product: "Cordless Drill 18V", quantity: 1 }], order_date: "2025-12-31" });
    expect(later.structuredContent!.lines[0]!.unit_price).toBe(99);

    const earlier = await asConnector(orgId, async (db) =>
      (
        await db.query<{ unit_price: number }>(
          `SELECT i.unit_price::float8 AS unit_price
           FROM public.order_items i JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
           WHERE o.order_no = 'SO-2025-0306' AND i.quantity = 2`,
        )
      ).rows,
    );
    expect(earlier).toEqual([{ unit_price: 94 }]);
  }, 60_000);

  it("dates the order today (UTC) by default and numbers it within that year", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const order = (await create({ customer: "riverside retail", items: [{ product: "Ball Valve 1/2 in", quantity: 4 }] }))
      .structuredContent!;
    expect(order.order_date).toBe(today);
    expect(order.order_no).toBe(`SO-${today.slice(0, 4)}-0001`);
  });

  it("gives two orders created at the same moment different numbers", async () => {
    const args = { customer: AL_NOOR, items: [{ product: "Jigsaw 650W", quantity: 1 }], order_date: "2025-12-30" };
    // Each is confirmed in its own form. On the approval page, two identical calls would share one request and one yes.
    const confirmed = async () =>
      (await postRpc<Awaited<ReturnType<typeof create>>>("tools/call", { name: "create_order", arguments: args }, "create_order", user.accessToken, CAN_SHOW_FORMS)).body.result!;
    const [a, b] = await Promise.all([confirmed(), confirmed()]);
    const numbers = [a.structuredContent!.order_no, b.structuredContent!.order_no].sort();
    expect(numbers).toHaveLength(2);
    expect(numbers[0]).not.toBe(numbers[1]);
    expect(numbers.every((n) => /^SO-2025-03\d\d$/.test(n))).toBe(true);
  }, 60_000);
});

describe("create_order is all or nothing", () => {
  it("rolls the order header back when a line fails in the database", async () => {
    const before = await orderCount(orgId);
    // Called directly, past the tool's validation, so Postgres's own
    // CHECK (quantity > 0) fails on the second line, after the header is in.
    const tenant = TenantContextSchema.parse({
      userId: user.userId,
      orgId,
      role: "admin",
      tier: "shared",
      dbBinding: null,
      requestId: crypto.randomUUID(),
    });
    const env = { HYPERDRIVE: { connectionString: inject("connectorDatabaseUrl") } };
    await expect(
      forTenant(env, tenant, (db) =>
        createOrder(db, tenantEnvelope(tenant), {
          customer: AL_NOOR,
          items: [
            { product: "Cordless Drill 18V", quantity: 1 },
            { product: "Tape Measure 5 m", quantity: 0 },
          ],
          orderDate: "2025-12-31",
        }),
      ),
    ).rejects.toMatchObject({ code: "23514" }); // check_violation
    expect(await orderCount(orgId)).toBe(before);
  }, 60_000);
});

describe("create_order refuses bad input with an error the model can act on", () => {
  it("rejects each invalid input, and saves nothing", async () => {
    const before = await orderCount(orgId);
    const drill = { product: "Cordless Drill 18V", quantity: 1 };
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ customer: AL_NOOR, items: [] }, /at least one item/],
      [{ customer: AL_NOOR, items: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }, /at most 20 items/],
      [{ customer: AL_NOOR, items: [{ ...drill, quantity: 0 }] }, /at least 1/],
      [{ customer: AL_NOOR, items: [{ ...drill, quantity: 1.5 }] }, /whole number/],
      [{ customer: AL_NOOR, items: [{ ...drill, quantity: 10_001 }] }, /at most 10000/],
      [{ customer: "   ", items: [drill] }, /email or exact name/],
      [{ customer: AL_NOOR, items: [{ ...drill, unit_price: 0.01 }] }, /unit_price/],
      [{ customer: AL_NOOR, items: [drill], org_id: "someone-else" }, /org_id/],
      [{ customer: AL_NOOR, items: [drill], order_date: "31/12/2025" }, /YYYY-MM-DD/],
      [{ customer: AL_NOOR, items: [drill], order_date: "2999-01-01" }, /must be between 2000-01-01 and 2100-12-31/],
      [{ customer: AL_NOOR, items: [drill, { product: "cordless drill 18v", quantity: 2 }] }, /more than once/],
    ];
    for (const [args, message] of cases) {
      expect(errorText(await create(args)), JSON.stringify(args)).toMatch(message);
    }
    expect(await orderCount(orgId)).toBe(before);
  }, 120_000);

  it("lists every unknown product in one error", async () => {
    const text = errorText(
      await create({
        customer: AL_NOOR,
        items: [
          { product: "Cordless Drill 18V", quantity: 1 },
          { product: "Hammer Drill", quantity: 1 },
          { product: "Sky Hook", quantity: 1 },
        ],
      }),
    );
    expect(text).toMatch(/^No order was created: no product "Hammer Drill", "Sky Hook" was found\./);
  });

  it("asks for the email when two customers share a name", async () => {
    await withOwnerDb((db) =>
      db.query(
        `INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, 'Corner Hardware', 'south@cornerhardware.example', 'Hyderabad')`,
        [orgId],
      ),
    );
    const text = errorText(await create({ customer: "corner hardware", items: [{ product: "Jigsaw 650W", quantity: 1 }] }));
    expect(text).toMatch(/more than one customer/);
    expect(text).toContain("orders@cornerhardware.example");
    expect(text).toContain("south@cornerhardware.example");

    const byEmail = await create({ customer: "SOUTH@cornerhardware.example", items: [{ product: "Jigsaw 650W", quantity: 1 }] });
    expect(byEmail.structuredContent?.customer).toBe("Corner Hardware");
  }, 60_000);
});

describe("another company's customers and products", () => {
  // The other company's names must get exactly the reply a made-up name gets,
  // so the error can't be used to learn what another company has.
  const sameShape = (text: string, name: string) => text.replace(name, "<name>");

  it("are 'not found', worded exactly like a customer that doesn't exist", async () => {
    const theirs = errorText(await create({ customer: "Quetta Wholesale", items: [{ product: "Jigsaw 650W", quantity: 1 }] }));
    const madeUp = errorText(await create({ customer: "Nobody Ltd", items: [{ product: "Jigsaw 650W", quantity: 1 }] }));
    expect(sameShape(theirs, "Quetta Wholesale")).toBe(sameShape(madeUp, "Nobody Ltd"));

    const theirEmail = errorText(await create({ customer: "buyer@quettawholesale.example", items: [{ product: "Jigsaw 650W", quantity: 1 }] }));
    expect(sameShape(theirEmail, "buyer@quettawholesale.example")).toBe(sameShape(madeUp, "Nobody Ltd"));
  }, 60_000);

  it("are 'not found', worded exactly like a product that doesn't exist", async () => {
    const theirs = errorText(await create({ customer: AL_NOOR, items: [{ product: "Garden Hose 20 m", quantity: 1 }] }));
    const madeUp = errorText(await create({ customer: AL_NOOR, items: [{ product: "Sky Hook", quantity: 1 }] }));
    expect(sameShape(theirs, "Garden Hose 20 m")).toBe(sameShape(madeUp, "Sky Hook"));
  }, 60_000);

  it("work the other way round too, and nothing is saved in either company", async () => {
    const strangerOrg = await orgIdOf(stranger.userId);
    const [mine, theirs] = [await orderCount(orgId), await orderCount(strangerOrg)];

    const text = errorText(await create({ customer: AL_NOOR, items: [{ product: "Garden Hose 20 m", quantity: 1 }] }, stranger));
    expect(text).toMatch(/no customer "accounts@alnoortraders\.example" was found/);

    expect([await orderCount(orgId), await orderCount(strangerOrg)]).toEqual([mine, theirs]);
  }, 60_000);

  it("can still be ordered by their own company", async () => {
    const result = await create(
      { customer: "Quetta Wholesale", items: [{ product: "Garden Hose 20 m", quantity: 2 }], order_date: "2025-06-01" },
      stranger,
    );
    expect(result.structuredContent).toMatchObject({ order_no: "SO-2025-0001", total: 42 });
  });
});
