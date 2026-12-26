import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../src/imports/schema";
import worker from "../src/index";
import { asConnector, withOwnerDb } from "./db";
import { callToolAs, orgIdOf } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The Worker's own queue() handler (src/index.ts), given the runtime's real batch objects. The other tests
// call the two consumers directly; these check that a message reaches the right one, and what the runtime is
// then told: acknowledge it, or deliver it again. Moving a message to the dead-letter queue after its last
// retry is Cloudflare's job and can't be run here, so that half is checked from cloudflare.config.ts.

const testEnv = env as unknown as Env;
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const line = (orderNo: string) => `${orderNo},2025-06-01,accounts@alnoortraders.example,Cordless Drill 18V,1,100.00`;

let a: SignedInUser;
let b: SignedInUser;
let aOrg: string;
let bOrg: string;
/** Everything the Worker tried to put on the queue, kept instead of sent. */
let queued: unknown[] = [];
let logs: Record<string, unknown>[] = [];

beforeAll(async () => {
  a = await signInWithOAuth("queue-a@example.com");
  b = await signInWithOAuth("queue-b@example.com");
  aOrg = await orgIdOf(a.userId);
  bOrg = await orgIdOf(b.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, aOrg)).toMatchObject({ copied: true }));
}, 120_000);

beforeEach(() => {
  queued = [];
  logs = [];
  vi.spyOn(testEnv.ORDER_IMPORTS, "send").mockImplementation(async (body) => {
    queued.push(body);
    return {} as QueueSendResponse;
  });
  vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (messages) => {
    for (const m of messages) queued.push(m.body);
    return {} as QueueSendBatchResponse;
  });
  vi.spyOn(console, "log").mockImplementation((text: unknown) => {
    if (typeof text === "string" && text.startsWith("{")) logs.push(JSON.parse(text) as Record<string, unknown>);
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => void vi.restoreAllMocks());

/** One batch through worker.queue(). `acked` and `retried` are the IDs of the messages, m0, m1 and so on. */
async function deliver(queue: string, bodies: unknown[], attempts = 1) {
  const batch = createMessageBatch(
    queue,
    bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, testEnv);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks, retried: result.retryMessages.map((m) => m.msgId) };
}

const outcomes = (event: "import_message" | "event_message") => logs.filter((l) => l.event === event).map((l) => l.outcome);

/** Starts an import through the tool and returns its ID and the one message it queued. */
async function startImport(orderNo: string): Promise<{ importId: string; message: ImportMessage }> {
  queued = [];
  const result = await callToolAs(a.accessToken, "bulk_import_orders", { csv: `${HEADER}\n${line(orderNo)}` });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  expect(queued).toHaveLength(1);
  return { importId: (result.structuredContent as { import_id: string }).import_id, message: queued[0] as ImportMessage };
}

const importState = (orgId: string, importId: string) =>
  asConnector(orgId, async (db) => ({
    status: (await db.query<{ status: string }>(`SELECT status FROM public.imports WHERE import_id = $1`, [importId])).rows[0]?.status,
    rows: (await db.query<{ status: string }>(`SELECT status FROM public.import_rows WHERE import_id = $1`, [importId])).rows.map((r) => r.status),
  }));

const orders = (orgId: string, orderNo: string) =>
  asConnector(orgId, async (db) => (await db.query(`SELECT 1 FROM public.orders WHERE order_no = $1`, [orderNo])).rowCount);

const withCompany = (message: ImportMessage, orgId: string) => ({ ...message, tenant: { ...message.tenant, orgId } });
const withoutCompany = <T extends { tenant: { orgId: string } }>(message: T) => {
  const { orgId: _dropped, ...tenant } = message.tenant;
  return { ...message, tenant };
};

describe("queue(): import messages", () => {
  it("writes the order and acknowledges the message", async () => {
    const { importId, message } = await startImport("IMP-Q-1");
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual({ acked: ["m0"], retried: [] });
    expect(await orders(aOrg, "IMP-Q-1")).toBe(1);
    expect((await importState(aOrg, importId)).rows).toEqual(["done"]);
  });

  it("asks for a retry when the sign-in database is down, and the retry imports the order once", async () => {
    const { message } = await startImport("IMP-Q-2");
    const down = vi.spyOn(testEnv.AUTH_DB, "prepare").mockImplementation(() => {
      throw new Error("D1 is down");
    });
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual({ acked: [], retried: ["m0"] });
    down.mockRestore();
    expect(await orders(aOrg, "IMP-Q-2")).toBe(0);

    expect(await deliver(IMPORT_QUEUE, [message], 2)).toEqual({ acked: ["m0"], retried: [] });
    expect(await deliver(IMPORT_QUEUE, [message], 3)).toEqual({ acked: ["m0"], retried: [] });
    expect(await orders(aOrg, "IMP-Q-2")).toBe(1);
  });

  it("from the dead-letter queue, marks the rows failed and writes no order", async () => {
    const { importId, message } = await startImport("IMP-Q-3");
    expect(await deliver(IMPORT_DLQ, [message])).toEqual({ acked: ["m0"], retried: [] });
    expect(outcomes("import_message")).toEqual(["marked_failed"]);
    expect((await importState(aOrg, importId)).rows).toEqual(["failed"]);
    expect(await orders(aOrg, "IMP-Q-3")).toBe(0);
  });

  it.each([IMPORT_QUEUE, IMPORT_DLQ])("on %s, writes nothing for a message naming another company, a made-up one, or none", async (queue) => {
    const orderNo = `IMP-Q-4-${queue === IMPORT_DLQ ? "DLQ" : "Q"}`;
    const { importId, message } = await startImport(orderNo);
    const bad = [withCompany(message, bOrg), withCompany(message, "no-such-company"), withoutCompany(message)];

    // Dropped, not retried: each would fail the same way every time.
    expect(await deliver(queue, bad)).toEqual({ acked: ["m0", "m1", "m2"], retried: [] });
    expect(outcomes("import_message")).toEqual(["not_this_company", "company_unavailable", "invalid_message"]);
    expect(await importState(aOrg, importId)).toEqual({ status: "queued", rows: [] });
    expect((await importState(bOrg, importId)).rows).toEqual([]);
    expect(await orders(aOrg, orderNo)).toBe(0);
    expect(await orders(bOrg, orderNo)).toBe(0);
  });

  it("handles each message of a batch on its own: a bad one doesn't stop or retry the good one", async () => {
    const { message } = await startImport("IMP-Q-5");
    expect(await deliver(IMPORT_QUEUE, ["not a message", message])).toEqual({ acked: ["m0", "m1"], retried: [] });
    expect(outcomes("import_message")).toEqual(["invalid_message", "imported"]);
    expect(await orders(aOrg, "IMP-Q-5")).toBe(1);
  });
});

describe("queue(): event messages", () => {
  type EventBody = { kind: "event"; eventId: string; tenant: { orgId: string; userId: string; requestId: string } };

  /** Saves an order through the tool and returns the event message it queued. */
  async function orderEvent(): Promise<EventBody> {
    queued = [];
    const result = await callToolAs(a.accessToken, "create_order", {
      customer: "accounts@alnoortraders.example",
      items: [{ product: "Cordless Drill 18V", quantity: 1 }],
    });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const message = (queued as EventBody[]).find((m) => m.kind === "event");
    expect(message).toBeDefined();
    return message!;
  }

  it("goes to the event consumer, not the import one", async () => {
    const message = await orderEvent();
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual({ acked: ["m0"], retried: [] });
    expect(outcomes("event_message")).toEqual(["published"]);
    expect(outcomes("import_message")).toEqual([]);
  });

  it("asks for a retry when the sign-in database is down", async () => {
    const message = await orderEvent();
    vi.spyOn(testEnv.AUTH_DB, "prepare").mockImplementation(() => {
      throw new Error("D1 is down");
    });
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual({ acked: [], retried: ["m0"] });
  });

  it("publishes nothing for a message naming another company, a made-up one, or none", async () => {
    const message = await orderEvent();
    queued = [];
    const bad = [
      { ...message, tenant: { ...message.tenant, orgId: bOrg } },
      { ...message, tenant: { ...message.tenant, orgId: "no-such-company" } },
      withoutCompany(message),
    ];
    expect(await deliver(IMPORT_QUEUE, bad)).toEqual({ acked: ["m0", "m1", "m2"], retried: [] });
    expect(outcomes("event_message")).toEqual(["not_found", "company_unavailable", "invalid_message"]);
    expect(queued).toEqual([]);
    // The event is still A's to publish.
    expect(await deliver(IMPORT_QUEUE, [message])).toEqual({ acked: ["m0"], retried: [] });
    expect(outcomes("event_message").at(-1)).toBe("published");
  });

  it("from the dead-letter queue, is left for the daily sweep", async () => {
    const message = await orderEvent();
    expect(await deliver(IMPORT_DLQ, [message])).toEqual({ acked: ["m0"], retried: [] });
    expect(outcomes("event_message")).toEqual(["left_for_later"]);
  });
});

describe("the dead-letter queue is wired up in cloudflare.config.ts", () => {
  const config = Object.values(
    import.meta.glob("../cloudflare.config.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>,
  )[0]!;
  /** The settings of the consumer of one queue: the text of its triggers.queue({ ... }) call. */
  const consumer = (name: string) => config.split("triggers.queue({").slice(1).find((block) => block.includes(`name: "${name}",`))?.split("})")[0];

  it("retries the import queue a few times, then moves the message to the queue the code calls dead-letter", () => {
    expect(consumer(IMPORT_QUEUE)).toMatch(/maxRetries: [1-9]/);
    expect(consumer(IMPORT_QUEUE)).toContain(`deadLetterQueue: "${IMPORT_DLQ}"`);
  });

  it("has a consumer for the dead-letter queue itself", () => {
    expect(consumer(IMPORT_DLQ)).toBeDefined();
  });
});
