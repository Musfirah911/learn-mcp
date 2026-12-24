import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { type QueueMessage, handleImportBatch } from "../src/imports/consumer";
import { buildImportMessages, parseImportCsv } from "../src/imports/csv";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../src/imports/schema";
import { asConnector, withOwnerDb } from "./db";
import { callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The queue consumer, called the way the Workers runtime calls it: with a
// batch of messages to ack or retry. Imports are started through the real
// bulk_import_orders tool (with the queue's sendBatch replaced by a spy that
// keeps the messages), then the test delivers the messages itself, so it can
// deliver one twice, or change the user's membership between two of them.

const testEnv = env as unknown as Env;
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";
const TAPE = "Tape Measure 5 m";

type Delivery = QueueMessage & { acked: boolean; retried: boolean };

const delivery = (body: unknown): Delivery => {
  const d: Delivery = {
    body,
    acked: false,
    retried: false,
    ack: () => void (d.acked = true),
    retry: () => void (d.retried = true),
  };
  return d;
};

/** Delivers messages to the consumer as one batch, and returns them to inspect. */
async function deliver(bodies: unknown[], queue = IMPORT_QUEUE): Promise<Delivery[]> {
  const messages = bodies.map(delivery);
  await handleImportBatch({ queue, messages }, testEnv);
  return messages;
}

/** Starts an import through the tool and returns its ID and the messages it queued. */
async function startImport(user: SignedInUser, lines: string[]): Promise<{ importId: string; messages: ImportMessage[] }> {
  const messages: ImportMessage[] = [];
  vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (sent) => {
    for (const m of sent) messages.push(m.body as ImportMessage);
    return {} as QueueSendBatchResponse;
  });
  const result = await callToolAs(user.accessToken, "bulk_import_orders", { csv: [HEADER, ...lines].join("\n") });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return { importId: (result.structuredContent as { import_id: string }).import_id, messages };
}

type Snapshot = {
  orders: { order_no: string; order_date: string; email: string }[];
  lines: { order_no: string; product: string; quantity: number; unit_price: number }[];
  rows: { row_no: number; order_no: string | null; status: string; reason: string | null }[];
  status: string | undefined;
  statusReason: string | null | undefined;
};

/** Everything an import could have written for a company, read as the connector under row-level security. */
const snapshot = (orgId: string, importId: string): Promise<Snapshot> =>
  asConnector(orgId, async (db) => {
    const orders = await db.query<Snapshot["orders"][number]>(
      `SELECT o.order_no, o.order_date::text AS order_date, c.email
       FROM public.orders o JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.order_no LIKE 'IMP-%' ORDER BY o.order_no`,
    );
    const lines = await db.query<Snapshot["lines"][number]>(
      `SELECT o.order_no, p.name AS product, i.quantity, i.unit_price::float8 AS unit_price
       FROM public.order_items i
       JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
       JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.order_no LIKE 'IMP-%' ORDER BY o.order_no, p.name`,
    );
    const rows = await db.query<Snapshot["rows"][number]>(
      `SELECT row_no, order_no, status, reason FROM public.import_rows WHERE import_id = $1 ORDER BY row_no`,
      [importId],
    );
    const imp = await db.query<{ status: string; status_reason: string | null }>(
      `SELECT status, status_reason FROM public.imports WHERE import_id = $1`,
      [importId],
    );
    return { orders: orders.rows, lines: lines.rows, rows: rows.rows, status: imp.rows[0]?.status, statusReason: imp.rows[0]?.status_reason };
  });

/** A user with their own company, holding the demo customers and products. */
async function adminWithCompany(email: string): Promise<{ user: SignedInUser; orgId: string }> {
  const user = await signInWithOAuth(email);
  const orgId = await orgIdOf(user.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));
  // The demo company's own orders are in the way of nothing: tests use IMP- numbers.
  return { user, orgId };
}

/** `n` one-line orders, numbered from `from`, e.g. IMP-A-001. */
const orderLines = (prefix: string, n: number, from = 1) =>
  Array.from({ length: n }, (_, i) => `IMP-${prefix}-${String(from + i).padStart(3, "0")},2024-03-05,${AL_NOOR},${DRILL},2,80.00`);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the import consumer writes orders", () => {
  let user: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user, orgId } = await adminWithCompany("consumer-happy@example.com"));
  });

  it("imports good orders with the file's prices, and records each bad row with a reason", async () => {
    const { importId, messages } = await startImport(user, [
      `IMP-H-001,2024-03-05,${AL_NOOR},${DRILL},2,80.00`, // 1: a two-line order
      `IMP-H-001,2024-03-05,${AL_NOOR},tape measure 5 M,3,6.5`, // 2: case doesn't matter
      `IMP-H-002,2024-03-06,${AL_NOOR},No Such Product,1,5.00`, // 3: unknown product
      `IMP-H-002,2024-03-06,${AL_NOOR},${DRILL},1,80.00`, // 4: good, but its order is spoiled by row 3
      `IMP-H-003,06/03/2024,${AL_NOOR},${DRILL},1,80.00`, // 5: bad date
      `IMP-H-004,2024-03-07,nobody@nowhere.example,${DRILL},1,80.00`, // 6: unknown customer
      `IMP-H-005,2024-03-07,${AL_NOOR},${DRILL},0,80.00`, // 7: bad quantity
      `IMP-H-006,2024-03-07,${AL_NOOR},${DRILL},1,-4`, // 8: bad price
      `IMP-H-007,2999-01-01,${AL_NOOR},${DRILL},1,80.00`, // 9: future date
      `SO-2025-0001,2024-03-07,${AL_NOOR},${DRILL},1,80.00`, // 10: the demo company already has this number
    ]);
    expect(messages).toHaveLength(1);

    const [message] = await deliver(messages);
    expect(message).toMatchObject({ acked: true, retried: false });

    const after = await snapshot(orgId, importId);
    // Only the whole, valid order is saved, at the prices in the file (the drill's list price is 94.00).
    expect(after.orders).toEqual([{ order_no: "IMP-H-001", order_date: "2024-03-05", email: AL_NOOR }]);
    expect(after.lines).toEqual([
      { order_no: "IMP-H-001", product: DRILL, quantity: 2, unit_price: 80 },
      { order_no: "IMP-H-001", product: TAPE, quantity: 3, unit_price: 6.5 },
    ]);

    // Every row has exactly one outcome, so the import is finished.
    expect(after.rows.map((r) => [r.row_no, r.status])).toEqual([
      [1, "done"], [2, "done"], [3, "failed"], [4, "failed"], [5, "failed"],
      [6, "failed"], [7, "failed"], [8, "failed"], [9, "failed"], [10, "failed"],
    ]);
    const reason = (rowNo: number) => after.rows.find((r) => r.row_no === rowNo)!.reason;
    expect(reason(1)).toBeNull();
    expect(reason(3)).toMatch(/No product named "No Such Product" was found/);
    expect(reason(4)).toMatch(/row 3 of the same order \("IMP-H-002"\) failed/);
    expect(reason(5)).toBe("order_date must be a date written YYYY-MM-DD.");
    expect(reason(6)).toMatch(/No customer with the email "nobody@nowhere.example"/);
    expect(reason(7)).toMatch(/quantity must be 1 to 10000/);
    expect(reason(8)).toMatch(/unit_price must be a plain number/);
    expect(reason(9)).toMatch(/in the future/);
    expect(reason(10)).toMatch(/An order numbered "SO-2025-0001" already exists/);
    expect(after.status).toBe("queued");
  });

  it("the same batch delivered twice creates no duplicates", async () => {
    const { importId, messages } = await startImport(user, [
      ...orderLines("D", 60),
      `IMP-D-001,2024-03-05,${AL_NOOR},${TAPE},5,6.00`, // a second line for the first order
      `IMP-D-099,2024-03-05,${AL_NOOR},Nothing Like This,1,1.00`, // one bad row
    ]);
    expect(messages).toHaveLength(2);

    const first = await deliver(messages);
    expect(first.every((m) => m.acked && !m.retried)).toBe(true);
    const once = await snapshot(orgId, importId);
    expect(once.orders.filter((o) => o.order_no.startsWith("IMP-D-"))).toHaveLength(60);
    expect(once.rows).toHaveLength(62);
    expect(once.rows.filter((r) => r.status === "failed").map((r) => r.row_no)).toEqual([62]);

    // The whole batch again, as at-least-once delivery allows, and then one
    // message a third time on its own.
    const second = await deliver(messages);
    expect(second.every((m) => m.acked && !m.retried)).toBe(true);
    await deliver([messages[0]]);

    expect(await snapshot(orgId, importId)).toEqual(once);
  });

  it("two deliveries of one message at the same moment still import each row once", async () => {
    const { importId, messages } = await startImport(user, orderLines("R", 10));
    await Promise.all([deliver(messages), deliver(messages)]);

    const after = await snapshot(orgId, importId);
    expect(after.orders.filter((o) => o.order_no.startsWith("IMP-R-"))).toHaveLength(10);
    expect(after.lines.filter((l) => l.order_no.startsWith("IMP-R-"))).toHaveLength(10);
    expect(after.rows.map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => "done"));
  });

  it("retries, and writes nothing, when the membership check can't reach its database", async () => {
    const { importId, messages } = await startImport(user, orderLines("T", 2));
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(testEnv.AUTH_DB, "prepare").mockImplementation(() => {
      throw new Error("D1 is unavailable");
    });

    const [message] = await deliver(messages);
    expect(message).toMatchObject({ acked: false, retried: true });
    vi.restoreAllMocks();
    expect((await snapshot(orgId, importId)).rows).toEqual([]);

    // The retry then imports everything.
    const [again] = await deliver(messages);
    expect(again).toMatchObject({ acked: true, retried: false });
    expect((await snapshot(orgId, importId)).rows.map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("drops a message that isn't an import message, without retrying it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const [garbage, wrongVersion] = await deliver(["not a message", { v: 2, tenant: {}, importId: "x", rows: [] }]);
    expect(garbage).toMatchObject({ acked: true, retried: false });
    expect(wrongVersion).toMatchObject({ acked: true, retried: false });
  });
});

describe("authority is re-checked for every message", () => {
  it("a user removed mid-import gets the remaining batches refused", async () => {
    const { user, orgId } = await adminWithCompany("consumer-removed@example.com");
    const { importId, messages } = await startImport(user, orderLines("X", 120));
    expect(messages).toHaveLength(3);

    // The first batch runs while the user is still an admin.
    await deliver([messages[0]]);
    const before = await snapshot(orgId, importId);
    expect(before.orders).toHaveLength(50);
    expect(before.status).toBe("queued");

    // Then the user is removed from the company.
    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(user.userId).run();

    const rest = await deliver([messages[1], messages[2]]);
    // Refused, not retried: trying again would refuse again.
    expect(rest.every((m) => m.acked && !m.retried)).toBe(true);

    const after = await snapshot(orgId, importId);
    expect(after.status).toBe("refused");
    expect(after.statusReason).toMatch(/no longer a member of the company/);
    // What was imported before the removal stays; nothing was added after it.
    expect(after.orders).toEqual(before.orders);
    expect(after.rows).toEqual(before.rows);
  });

  it("a user demoted to member mid-import gets the remaining batches refused", async () => {
    const { user, orgId } = await adminWithCompany("consumer-demoted@example.com");
    const { importId, messages } = await startImport(user, orderLines("Y", 60));
    await deliver([messages[0]]);

    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(user.userId).run();
    const [second] = await deliver([messages[1]]);
    expect(second).toMatchObject({ acked: true, retried: false });

    const after = await snapshot(orgId, importId);
    expect(after.status).toBe("refused");
    expect(after.statusReason).toMatch(/no longer an admin of the company/);
    expect(after.orders).toHaveLength(50);
    expect(after.rows).toHaveLength(50);

    // Made admin again, the import stays refused: a stopped import doesn't restart by itself.
    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'owner' WHERE "userId" = ?`).bind(user.userId).run();
    await deliver([messages[1]]);
    expect((await snapshot(orgId, importId)).orders).toHaveLength(50);
  });
});

describe("a message can't reach another company", () => {
  let alice: SignedInUser;
  let aliceOrg: string;
  let bob: SignedInUser;
  let bobOrg: string;

  beforeAll(async () => {
    ({ user: alice, orgId: aliceOrg } = await adminWithCompany("consumer-alice@example.com"));
    ({ user: bob, orgId: bobOrg } = await adminWithCompany("consumer-bob@example.com"));
  });

  it("a message for another company writes nothing", async () => {
    const { importId, messages } = await startImport(alice, orderLines("Z", 3));
    const real = messages[0]!;
    const emptyAlice = await snapshot(aliceOrg, importId);
    const emptyBob = await snapshot(bobOrg, importId);
    expect(emptyAlice).toMatchObject({ orders: [], rows: [], status: "queued" });
    expect(emptyBob.status).toBeUndefined(); // Bob's company can't even see the import

    const forged: ImportMessage[] = [
      // Alice's import ID in an envelope for Bob's company and Bob himself (a real admin there).
      { ...real, tenant: { ...real.tenant, orgId: bobOrg, userId: bob.userId } },
      // Bob's company, but still naming Alice as the user.
      { ...real, tenant: { ...real.tenant, orgId: bobOrg } },
      // Alice's company, naming Bob, who is not a member of it: it must not even stop her import.
      { ...real, tenant: { ...real.tenant, userId: bob.userId } },
    ];
    const delivered = await deliver(forged);
    // Dropped, not retried.
    expect(delivered.every((m) => m.acked && !m.retried)).toBe(true);

    expect(await snapshot(aliceOrg, importId)).toEqual(emptyAlice);
    expect(await snapshot(bobOrg, importId)).toEqual(emptyBob);

    // The dead-letter consumer refuses the same forgeries.
    await deliver(forged, IMPORT_DLQ);
    expect(await snapshot(aliceOrg, importId)).toEqual(emptyAlice);
    expect(await snapshot(bobOrg, importId)).toEqual(emptyBob);

    // The real message still works afterwards, and only in Alice's company.
    await deliver([real]);
    expect((await snapshot(aliceOrg, importId)).orders).toHaveLength(3);
    expect((await snapshot(bobOrg, importId)).orders).toEqual([]);
    // Many deliveries, each opening its own database connections, so it needs longer than the default.
  }, 300_000);
});

describe("the dead-letter queue's consumer", () => {
  it("marks a dead message's rows failed, so the import finishes, and keeps rows that were done", async () => {
    const { user, orgId } = await adminWithCompany("consumer-dlq@example.com");
    const { importId, messages } = await startImport(user, orderLines("Q", 60));
    // The first message was imported; the second ran out of retries.
    await deliver([messages[0]]);
    const [dead] = await deliver([messages[1]], IMPORT_DLQ);
    expect(dead).toMatchObject({ acked: true, retried: false });

    const after = await snapshot(orgId, importId);
    expect(after.orders).toHaveLength(50);
    expect(after.rows).toHaveLength(60); // every row has an outcome: finished
    expect(after.rows.filter((r) => r.status === "done")).toHaveLength(50);
    const failed = after.rows.filter((r) => r.status === "failed");
    expect(failed.map((r) => r.row_no)).toEqual(Array.from({ length: 10 }, (_, i) => 51 + i));
    expect(failed[0]!.reason).toBe("This row could not be imported after several tries. Import it again in a new file.");

    // A dead copy of the message that did succeed changes nothing.
    await deliver([messages[0]], IMPORT_DLQ);
    expect(await snapshot(orgId, importId)).toEqual(after);
  });
});
