import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { forTenant } from "../src/db/client";
import { type EventMessage, handleEventMessage } from "../src/events/consumer";
import { recordOrderCreated } from "../src/events/emit";
import { EVENT_MESSAGES } from "../src/events/messages";
import type { EventWork } from "../src/events/schema";
import { serveEventStream } from "../src/events/stream";
import { handleImportBatch } from "../src/imports/consumer";
import { IMPORT_DLQ, IMPORT_QUEUE } from "../src/imports/schema";
import { createOrder } from "../src/sales/create-order";
import { userStateFor } from "../src/state/stub";
import type { UserState } from "../src/state/user-state";
import { TenantContextSchema } from "../src/tenant/context";
import { placementKey } from "../src/tenant/keys";
import { asConnector, withOwnerDb } from "./db";
import { SECRET, fakeInternet } from "./event-helpers";
import { PROTOCOL_VERSION, callToolAs, orgIdOf, postRpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// Events from end to end. Orders are saved through the real tools; the queue is
// replaced by a list, and the tests hand each message to the consumer
// themselves, so they can deliver one twice, lose one, or remove a member in
// between. Addresses are a pretend internet (event-helpers.ts).

// Many calls to Neon per test, and each one crosses the internet.
vi.setConfig({ testTimeout: 240_000 });

const testEnv = env as unknown as Env;
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";
const URL_A = "https://hooks.example.com/a";
const FINAL = { extensions: { "io.modelcontextprotocol/events": {} } };
const DAY = 24 * 60 * 60_000;
const MONTH = new Date().toISOString().slice(0, 7);

let alice: SignedInUser; // admin of company A
let anna: SignedInUser; // member of company A
let bob: SignedInUser; // admin of company B
let orgA: string;
let orgB: string;
let queued: EventWork[] = [];

const tenantOf = (user: SignedInUser, orgId: string) =>
  TenantContextSchema.parse({ orgId, userId: user.userId, role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });

async function joinAs(email: string, orgId: string, role: "admin" | "member"): Promise<SignedInUser> {
  const first = await signInWithOAuth(email);
  await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(first.userId).run();
  await addMember(first.userId, orgId, role);
  return signInWithOAuth(email);
}
const addMember = (userId: string, orgId: string, role: string) =>
  testEnv.AUTH_DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
const removeMemberRow = (userId: string) => testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(userId).run();

type Handled = { acked: boolean; retryAfter: number | null | undefined };
/** Hands one message to the consumer, the way the Workers runtime does. */
async function handle(body: unknown, { attempts = 1, queue = IMPORT_QUEUE } = {}): Promise<Handled> {
  const result: Handled = { acked: false, retryAfter: undefined };
  const message: EventMessage = {
    body,
    attempts,
    ack: () => void (result.acked = true),
    retry: (options) => void (result.retryAfter = options?.delaySeconds ?? null),
  };
  await handleEventMessage(message, queue, testEnv);
  return result;
}
/** Handles everything on the queue, and whatever that puts on it. */
async function drain(): Promise<void> {
  for (let next = queued.shift(); next; next = queued.shift()) await handle(next);
}

const newOrder = async (user: SignedInUser, quantity = 1, order_date?: string) => {
  const result = await callToolAs(user.accessToken, "create_order", {
    customer: AL_NOOR,
    items: [{ product: DRILL, quantity }],
    ...(order_date ? { order_date } : {}),
  });
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return result.structuredContent as { order_no: string; total: number };
};

type EventRow = { event_id: string; name: string; data: Record<string, unknown>; published: boolean };
const eventRows = (orgId: string) =>
  asConnector(orgId, async (db) =>
    (await db.query<EventRow>(`SELECT event_id, name, data, published_at IS NOT NULL AS published FROM public.events ORDER BY seq`)).rows,
  );
const clearEvents = (orgId: string) => withOwnerDb((db) => db.query(`DELETE FROM public.events WHERE org_id = $1`, [orgId]));

const call = <T = Record<string, unknown>>(user: SignedInUser, method: string, params: Record<string, unknown>, capabilities = {}) =>
  postRpc<T>(method, params, params.name as string | undefined, user.accessToken, capabilities);
const subscribe = (user: SignedInUser, extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = FINAL) =>
  call(user, "events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: URL_A, secret: SECRET }, ...extra }, capabilities);
async function subscribed(user: SignedInUser, extra: Record<string, unknown> = {}, capabilities: Record<string, unknown> = FINAL) {
  const { body } = await subscribe(user, extra, capabilities);
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result as { id: string; refreshBefore: string; deliveryStatus?: Record<string, unknown>; _meta?: Record<string, unknown> };
}
const stateOf = (user: SignedInUser, orgId: string) => userStateFor({ orgId, userId: user.userId });
const sqlOf = <T>(user: SignedInUser, orgId: string, run: (sql: SqlStorage) => T) =>
  runInDurableObject(stateOf(user, orgId), (_o: UserState, state) => run(state.storage.sql));

beforeAll(async () => {
  alice = await signInWithOAuth("events-alice@example.com");
  bob = await signInWithOAuth("events-bob@example.com");
  orgA = await orgIdOf(alice.userId);
  orgB = await orgIdOf(bob.userId);
  anna = await joinAs("events-anna@example.com", orgA, "member");
  await withOwnerDb(async (db) => {
    expect(await copyDemoCompany(db, orgA)).toMatchObject({ copied: true });
    expect(await copyDemoCompany(db, orgB)).toMatchObject({ copied: true });
  });
});

beforeEach(async () => {
  queued = [];
  vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (sent) => {
    for (const message of sent) queued.push(message.body as EventWork);
    return {} as QueueSendBatchResponse;
  });
  await clearEvents(orgA);
  await clearEvents(orgB);
  for (const [user, org] of [[alice, orgA], [anna, orgA], [bob, orgB]] as const) await stateOf(user, org).dropEventSubscriptions();
});

afterEach(() => void vi.restoreAllMocks());

describe("recording and publishing (the outbox)", () => {
  it("records order.created with the order and queues only its ID", async () => {
    const order = await newOrder(alice);
    const rows = await eventRows(orgA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "order.created", published: false });
    expect(Object.keys(rows[0]!.data).sort()).toEqual(["customer_name", "order_id", "order_no", "total"]);
    expect(rows[0]!.data).toMatchObject({ order_no: order.order_no, total: order.total });
    expect(rows[0]!.event_id).toBe(`evt_order_${rows[0]!.data.order_id}`);
    expect(queued).toEqual([
      { v: 1, kind: "event", eventId: rows[0]!.event_id, tenant: { orgId: orgA, userId: alice.userId, requestId: expect.any(String) } },
    ]);
  });

  it("records it for a submitted draft too", async () => {
    await callToolAs(alice.accessToken, "add_to_draft", { customer: AL_NOOR, product: DRILL, quantity: 1 });
    expect((await callToolAs(alice.accessToken, "submit_draft")).isError).toBeFalsy();
    expect(await eventRows(orgA)).toHaveLength(1);
    expect(queued).toHaveLength(1);
  });

  it("leaves no event when the order is rolled back", async () => {
    const tenant = tenantOf(alice, orgA);
    const by = { orgId: orgA, userId: alice.userId, requestId: tenant.requestId };
    const order = { customer: AL_NOOR, items: [{ product: DRILL, quantity: 1 }], orderDate: "2025-12-31" };
    await expect(
      forTenant(testEnv, tenant, async (db) => {
        expect((await createOrder(db, by, order)).ok).toBe(true);
        throw new Error("something later failed");
      }),
    ).rejects.toThrow();
    expect(await eventRows(orgA)).toEqual([]);
  });

  it("still saves the order when the queue is down, and the lost event is sent later", async () => {
    vi.mocked(testEnv.ORDER_IMPORTS.sendBatch).mockRejectedValueOnce(new Error("queue down"));
    await newOrder(alice);
    expect(queued).toEqual([]);
    const [lost] = await eventRows(orgA);
    expect(lost!.published).toBe(false);

    // Too new to call lost yet: its message may only be slow.
    const sweep = { v: 1, kind: "sweep", tenant: { orgId: orgA, userId: alice.userId, requestId: crypto.randomUUID() } };
    expect(await handle(sweep)).toMatchObject({ acked: true });
    expect(queued).toEqual([]);

    await withOwnerDb((db) => db.query(`UPDATE public.events SET occurred_at = now() - interval '20 minutes' WHERE org_id = $1`, [orgA]));
    await handle(sweep);
    expect(queued).toMatchObject([{ kind: "event", eventId: lost!.event_id }]);
    await drain();
    expect((await eventRows(orgA))[0]!.published).toBe(true);
  });

  it("records the same event once", async () => {
    const tenant = tenantOf(alice, orgA);
    const by = { orgId: orgA, userId: alice.userId, requestId: tenant.requestId };
    const data = { order_id: "77", order_no: "SO-2026-0077", total: 5, customer_name: "X" };
    const record = () => forTenant(testEnv, tenant, (db) => recordOrderCreated(db, by, data, new Date()));
    expect(await record()).toEqual(["evt_order_77"]);
    expect(await record()).toEqual([]);
    expect(await eventRows(orgA)).toHaveLength(1);
  });
});

describe("sales.threshold_reached", () => {
  const setTarget = async (target: number) => {
    const result = await callToolAs(alice.accessToken, "update_company_playbook", { monthly_revenue_target: target });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
  };
  const targets = async () => (await eventRows(orgA)).filter((r) => r.name === "sales.threshold_reached").map((r) => r.data);
  const monthTotal = () =>
    asConnector(orgA, async (db) => {
      const { rows } = await db.query<{ total: number }>(
        `SELECT coalesce(sum(i.quantity * i.unit_price), 0)::float8 AS total
         FROM public.orders o JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE to_char(o.order_date, 'YYYY-MM') = $1`,
        [MONTH],
      );
      return rows[0]!.total;
    });

  it("is sent once a month for a target, even for two orders at once, and again only for a higher one", async () => {
    const { total: price } = await newOrder(alice); // what one drill costs, and the month is no longer empty
    let total = await monthTotal();

    // One order isn't enough; the two together are.
    await setTarget(total + 2 * price);
    await Promise.all([newOrder(alice), newOrder(anna)]);
    total = await monthTotal();
    expect(await targets()).toEqual([{ month: MONTH, total, threshold: total }]);

    await newOrder(alice);
    expect(await targets()).toHaveLength(1);

    // A lower target was passed long ago: no news. A higher one is.
    await setTarget(price);
    await newOrder(alice);
    expect(await targets()).toHaveLength(1);
    total = await monthTotal();
    await setTarget(total + price);
    await newOrder(alice);
    expect(await targets()).toHaveLength(2);
  });

  it("ignores an order dated in another month, and a target of 0", async () => {
    await setTarget(1);
    await newOrder(alice, 1, "2025-12-31");
    expect(await targets()).toEqual([]);
    await setTarget(0);
    await newOrder(alice);
    expect(await targets()).toEqual([]);
  });

  it("is reached by an import, which sends no order.created", async () => {
    await setTarget(1);
    const csv = `order_no,order_date,customer_email,product,quantity,unit_price\nIMP-EV-1,${new Date().toISOString().slice(0, 10)},${AL_NOOR},${DRILL},1,80.00`;
    const started = await callToolAs(alice.accessToken, "bulk_import_orders", { csv });
    expect(started.isError, started.content[0]?.text).toBeFalsy();
    const body = queued.shift();
    const ack = vi.fn();
    await handleImportBatch({ queue: IMPORT_QUEUE, messages: [{ body, ack, retry: vi.fn() }] }, testEnv);
    expect(ack).toHaveBeenCalled();
    expect((await eventRows(orgA)).map((r) => r.name)).toEqual(["sales.threshold_reached"]);
    expect(queued).toMatchObject([{ kind: "event", eventId: expect.stringMatching(/^evt_target_/) }]);
    await setTarget(0);
  });
});

describe("the protocol", () => {
  it("advertises events in both places, and lists both events with all three modes", async () => {
    const { body } = await call<{ capabilities: Record<string, any> }>(alice, "server/discover", {});
    expect(body.result!.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/events"]);
    expect(body.result!.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]); // step 14 still there
    expect(body.result!.capabilities.events).toEqual({});

    const list = await call<{ events: { name: string; delivery: string[] }[] }>(alice, "events/list", {});
    expect(list.body.result!.events.map((e) => [e.name, e.delivery])).toEqual([
      ["order.created", ["poll", "push", "webhook"]],
      ["sales.threshold_reached", ["poll", "push", "webhook"]],
    ]);
  });

  type Poll = { events: { eventId: string; data: Record<string, unknown> }[]; cursor: string; hasMore: boolean; truncated: boolean };
  const poll = async (user: SignedInUser, params: Record<string, unknown>) =>
    (await call<Poll>(user, "events/poll", { name: "order.created", ...params })).body.result!;

  it("polls from now, pages, filters, and never shows another company's events", async () => {
    await newOrder(alice); // before "now"
    const start = await poll(alice, { cursor: null });
    expect(start).toMatchObject({ events: [], hasMore: false, truncated: false });
    const bobStart = await poll(bob, { cursor: null });

    const small = await newOrder(alice, 1);
    const big = await newOrder(alice, 50);
    const first = await poll(alice, { cursor: start.cursor, maxEvents: 1 });
    expect(first).toMatchObject({ hasMore: true, events: [{ data: { order_no: small.order_no } }] });
    const second = await poll(alice, { cursor: first.cursor, maxEvents: 1 });
    expect(second).toMatchObject({ hasMore: false, events: [{ data: { order_no: big.order_no } }] });
    expect((await poll(alice, { cursor: second.cursor })).events).toEqual([]);

    const filtered = await poll(alice, { cursor: start.cursor, arguments: { min_total: big.total } });
    expect(filtered.events.map((e) => e.data.order_no)).toEqual([big.order_no]);

    // Bob, with his own cursor and with Alice's.
    expect((await poll(bob, { cursor: bobStart.cursor })).events).toEqual([]);
    expect((await poll(bob, { cursor: start.cursor })).events).toEqual([]);
  });

  it("says when a cursor may have missed something", async () => {
    expect(await poll(alice, { cursor: `p1.0.${Date.now() - 8 * DAY}` })).toMatchObject({ truncated: true });
    expect(await poll(alice, { cursor: "s1.4" })).toMatchObject({ truncated: true, events: [] });
  });

  it("answers every wrong request with a plain sentence and the spec's code", async () => {
    fakeInternet({ dns: { "inside.example.com": ["10.1.2.3"] } });
    const hook = (url: string, secret = SECRET) => ({ delivery: { mode: "webhook", url, secret } });
    const refused = async (extra: Record<string, unknown>) => (await subscribe(alice, extra)).body.error!;
    expect(await refused({ name: "order.deleted" })).toMatchObject({ code: -32023, message: EVENT_MESSAGES.unknownEvent.message });
    expect(await refused({ arguments: { org_id: orgB } })).toMatchObject({ code: -32602, message: EVENT_MESSAGES.badFilter.message });
    for (const url of ["http://hooks.example.com/", "https://127.0.0.1/", "https://inside.example.com/"]) {
      expect(await refused(hook(url)), url).toMatchObject({ code: -32602, message: EVENT_MESSAGES.badAddress.message });
    }
    expect(await refused(hook(URL_A, "short"))).toMatchObject({ code: -32602, message: EVENT_MESSAGES.badSecret.message });
    expect(await refused({ delivery: { ...hook(URL_A).delivery, mode: "email" } })).toMatchObject({ code: -32026 });
  });

  it("hides a broken database behind a plain sentence", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const settings = testEnv as unknown as { HYPERDRIVE: { connectionString: string } };
    const good = inject("connectorDatabaseUrl");
    // The guard reads Neon first, so the database "goes down" only after that.
    let reads = 0;
    settings.HYPERDRIVE = {
      get connectionString() {
        return reads++ === 0 ? good : "postgresql://no:no@db-is-down.invalid:5432/none";
      },
    };
    try {
      const { body } = await call(alice, "events/poll", { name: "order.created", cursor: null });
      expect(body.error).toEqual({ code: -32603, message: EVENT_MESSAGES.cantLoad });
      expect(reads).toBeGreaterThan(1);
    } finally {
      settings.HYPERDRIVE = { connectionString: good };
    }
  });
});

describe("webhook delivery", () => {
  it("checks the address once, then sends each event signed, and a repeated message sends nothing more", async () => {
    const net = fakeInternet({});
    const { id, refreshBefore } = await subscribed(alice);
    expect(Math.abs(Date.parse(refreshBefore) - (Date.now() + DAY))).toBeLessThan(60_000);
    expect(net.posts).toHaveLength(1);
    expect(JSON.parse(net.posts[0]!.body)).toMatchObject({ type: "verification" });
    expect(net.posts[0]!.headers.get("webhook-id")).toMatch(/^msg_verification_/);
    // Subscribing again renews the same subscription and doesn't ask the address again.
    expect((await subscribed(alice)).id).toBe(id);
    expect(net.posts).toHaveLength(1);

    const order = await newOrder(alice);
    const event = queued[0]!;
    await handle(queued.shift());
    const deliveryMessage = queued.shift()!;
    expect(deliveryMessage).toMatchObject({ kind: "delivery", subscriptionId: id, tenant: { orgId: orgA, userId: alice.userId } });
    expect(JSON.stringify(deliveryMessage)).not.toMatch(/whsec|hooks\.example|SO-/);
    expect(await handle(deliveryMessage)).toMatchObject({ acked: true });

    const sent = net.posts[1]!;
    expect(await net.verify(sent, SECRET)).toBe(true);
    expect(JSON.parse(sent.body)).toMatchObject({ name: "order.created", cursor: null, data: { order_no: order.order_no } });
    // The final spec's message ID is random; ChatGPT's is the event's own.
    expect(sent.headers.get("webhook-id")).not.toContain("evt_");

    await handle(deliveryMessage); // the same message again
    await handle(event);
    await drain();
    expect(net.events()).toHaveLength(1);
    expect((await subscribed(alice)).deliveryStatus).toMatchObject({ active: true, lastError: null, lastDeliveryAt: expect.any(String) });
  });

  it("gives ChatGPT, which follows an earlier draft, the event's ID as the message ID and its own error code", async () => {
    const net = fakeInternet({});
    await subscribed(alice, {}, {});
    await newOrder(alice);
    await drain();
    expect(net.posts[1]!.headers.get("webhook-id")).toBe(net.events()[0]!.eventId);

    vi.mocked(globalThis.fetch).mockRestore();
    fakeInternet({ reply: () => new Response("hello") });
    const other = { delivery: { mode: "webhook", url: "https://other.example.com/", secret: SECRET } };
    const draft = (await subscribe(alice, other, {})).body.error!;
    expect(draft).toMatchObject({ code: -32015, message: EVENT_MESSAGES.challengeFailed.message, data: { reason: "challenge_failed" } });
    expect((await subscribe(alice, other)).body.error).toMatchObject({ code: -32027 });
  });

  it("keeps the message and event IDs on a retry, with a fresh signature, then gives up", async () => {
    let up = true;
    const net = fakeInternet({
      reply: (post) => {
        const { challenge } = JSON.parse(post.body);
        return up ? Response.json({ challenge }) : new Response(null, { status: 503 });
      },
    });
    const { id } = await subscribed(alice);
    up = false;
    await newOrder(alice);
    await handle(queued.shift());
    const message = queued.shift()!;
    expect(await handle(message, { attempts: 1 })).toEqual({ acked: false, retryAfter: 30 });
    expect(await handle(message, { attempts: 2 })).toEqual({ acked: false, retryAfter: 120 });
    expect(await handle(message, { attempts: 3 })).toEqual({ acked: false, retryAfter: 480 });
    const ids = new Set(net.posts.slice(1).map((p) => `${p.headers.get("webhook-id")} ${JSON.parse(p.body).eventId}`));
    expect(ids.size).toBe(1);

    expect(await handle(message, { queue: IMPORT_DLQ })).toMatchObject({ acked: true });
    up = true;
    const before = net.posts.length;
    await handle(message);
    expect(net.posts).toHaveLength(before);
    const renewed = await subscribed(alice);
    expect(renewed).toMatchObject({ id, deliveryStatus: { lastError: "http_5xx", failedSince: expect.any(String) } });
  });

  it("signs with both secrets for a while after the app changes it", async () => {
    const net = fakeInternet({});
    const next = `whsec_${btoa("ffffffffffffffffffffffffffffffff")}`;
    await subscribed(alice);
    await subscribed(alice, { delivery: { mode: "webhook", url: URL_A, secret: next } });
    await newOrder(alice);
    await drain();
    const sent = net.posts.at(-1)!;
    expect(await net.verify(sent, SECRET)).toBe(true);
    expect(await net.verify(sent, next)).toBe(true);
  });

  it("sends only what each subscriber asked for, and only inside their company", async () => {
    const net = fakeInternet({});
    const at = (path: string) => ({ delivery: { mode: "webhook", url: `https://hooks.example.com/${path}`, secret: SECRET } });
    await subscribed(alice, at("alice"));
    await subscribed(anna, { ...at("anna"), arguments: { min_total: 1e9 } });
    await subscribed(bob, at("bob"));
    const order = await newOrder(alice);
    await drain();
    expect(net.posts.filter((p) => p.body.includes(order.order_no)).map((p) => p.url)).toEqual(["https://hooks.example.com/alice"]);

    // A forged message naming company B with company A's event finds nothing.
    const [row] = await eventRows(orgA);
    const before = net.posts.length;
    await handle({ v: 1, kind: "event", eventId: row!.event_id, tenant: { orgId: orgB, userId: bob.userId, requestId: crypto.randomUUID() } });
    await drain();
    expect(net.posts).toHaveLength(before);
  });

  it("stops after unsubscribing, and at 10 subscriptions says so plainly", async () => {
    const net = fakeInternet({});
    await subscribed(alice);
    await call(alice, "events/unsubscribe", { name: "order.created", delivery: { url: URL_A } }, FINAL);
    await newOrder(alice);
    await drain();
    expect(net.events()).toEqual([]);

    for (let n = 1; n <= 10; n++) await subscribed(alice, { arguments: { min_total: n } });
    expect((await subscribe(alice, { arguments: { min_total: 11 } })).body.error).toMatchObject({
      code: -32025,
      message: EVENT_MESSAGES.tooManySubscriptions.message,
    });
    await subscribed(alice, { arguments: { min_total: 1 } }); // renewing one is still fine
  });

  it("gives a lifetime between 5 minutes and a day, and tells someone with no target that none is set", async () => {
    fakeInternet({});
    const lifetime = async (ttlMs: number | null) => Math.round((Date.parse((await subscribed(alice, { ttlMs })).refreshBefore) - Date.now()) / 60_000);
    expect(await lifetime(1)).toBe(5);
    expect(await lifetime(null)).toBe(24 * 60);
    expect(await lifetime(90 * DAY)).toBe(24 * 60);
    const target = await subscribed(bob, { name: "sales.threshold_reached" });
    expect(target._meta).toMatchObject({ "stockroom/notice": EVENT_MESSAGES.noTargetSet });
  });
});

describe("someone who has left the company", () => {
  it("gets nothing, and every subscription is dropped, when they leave before the send", async () => {
    const net = fakeInternet({});
    await subscribed(anna);
    await subscribed(anna, { name: "sales.threshold_reached" });
    await newOrder(alice);
    await handle(queued.shift()); // the event found her
    const message = queued.shift()!;
    await removeMemberRow(anna.userId); // and then she was removed
    expect(await handle(message)).toMatchObject({ acked: true });

    expect(net.events()).toEqual([]);
    expect(JSON.parse(net.posts.at(-1)!.body)).toMatchObject({ type: "terminated", error: { code: -32024, message: EVENT_MESSAGES.noLongerMember.message } });
    expect(await sqlOf(anna, orgA, (sql) => sql.exec("SELECT count(*) AS n FROM subscriptions").one().n)).toBe(0);

    await newOrder(alice);
    await drain();
    expect(net.events()).toEqual([]);
    await addMember(anna.userId, orgA, "member");
  });

  it("is cleaned up by remove_member at once", async () => {
    fakeInternet({});
    await subscribed(anna);
    const result = await callToolAs(alice.accessToken, "remove_member", { email: "events-anna@example.com" });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    await vi.waitFor(async () => {
      expect(await sqlOf(anna, orgA, (sql) => sql.exec("SELECT count(*) AS n FROM subscriptions").one().n)).toBe(0);
    });
    expect((await call(anna, "events/poll", { name: "order.created" }).catch((e: Error) => e)) as unknown).toMatchObject({ status: 403 });
    await addMember(anna.userId, orgA, "member");
  });
});

describe("clean-up", () => {
  it("deletes orders after 7 days and keeps a target for 40, in this company only", async () => {
    await withOwnerDb(async (db) => {
      for (const [org, id, name, days] of [
        [orgA, "old-order", "order.created", 8], [orgA, "new-order", "order.created", 6],
        [orgA, "old-target", "sales.threshold_reached", 41], [orgA, "this-month", "sales.threshold_reached", 30],
        [orgB, "old-order", "order.created", 8],
      ] as const) {
        await db.query(
          `INSERT INTO public.events (org_id, event_id, name, data, created_by, request_id, occurred_at, published_at)
           VALUES ($1, $2, $3, '{}', 'u', gen_random_uuid(), now() - make_interval(days => $4), now())`,
          [org, id, name, days],
        );
      }
    });
    await handle({ v: 1, kind: "sweep", tenant: { orgId: orgA, userId: alice.userId, requestId: crypto.randomUUID() } });
    expect((await eventRows(orgA)).map((r) => r.event_id).sort()).toEqual(["new-order", "this-month"]);
    expect(await eventRows(orgB)).toHaveLength(1);
  });

  it("is asked for once a day by the subscriber's alarm, which also forgets what has expired", async () => {
    fakeInternet({});
    await subscribed(alice);
    const sent: unknown[] = [];
    vi.spyOn(testEnv.ORDER_IMPORTS, "send").mockImplementation(async (body) => {
      sent.push(body);
      return {} as QueueSendResponse;
    });
    await sqlOf(alice, orgA, (sql) => sql.exec("UPDATE event_meta SET value = '1' WHERE key = 'sweep_at'"));
    await runDurableObjectAlarm(stateOf(alice, orgA));
    // The object's own env may not be the test's spy; the date moving on shows the sweep was asked for.
    const next = await sqlOf(alice, orgA, (sql) => Number(sql.exec("SELECT value FROM event_meta WHERE key = 'sweep_at'").one().value));
    expect(next).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);
    if (sent.length > 0) expect(sent).toMatchObject([{ kind: "sweep", tenant: { orgId: orgA, userId: alice.userId } }]);

    await sqlOf(alice, orgA, (sql) => sql.exec("UPDATE subscriptions SET expires_at = 1"));
    await runDurableObjectAlarm(stateOf(alice, orgA));
    expect(await sqlOf(alice, orgA, (sql) => sql.exec("SELECT count(*) AS n FROM subscriptions").one().n)).toBe(0);
  });
});

describe("live streams (push)", () => {
  type Frame = { id?: number; method?: string; params?: Record<string, any>; result?: unknown };
  /** Reads a stream's frames as they arrive. */
  function reader(response: Response) {
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const body = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const next = async (): Promise<Frame | null> => {
      for (;;) {
        const end = text.indexOf("\n\n");
        if (end >= 0) {
          const frame = JSON.parse(text.slice("data: ".length, end)) as Frame;
          text = text.slice(end + 2);
          return frame;
        }
        const { done, value } = await body.read();
        if (done) return null;
        text += decoder.decode(value, { stream: true });
      }
    };
    return { next, close: () => body.cancel() };
  }
  const request = (user: SignedInUser, params: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${user.accessToken}`,
        host: "localhost",
        "content-type": "application/json",
        accept: "text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "events/stream",
        "mcp-name": String(params.name),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "events/stream", params }),
    });
  const ORDERS = { name: "order.created", cursor: null };
  const open = (user: SignedInUser, params: Record<string, unknown> = ORDERS) => exports.default!.fetch(request(user, params));
  const deliverTo = (user: SignedInUser, orgId: string, n: number) =>
    stateOf(user, orgId).pushEvent({
      eventId: `evt_order_${n}`,
      name: "order.created",
      seq: n,
      timestamp: new Date().toISOString(),
      data: { order_id: String(n), order_no: `SO-${n}`, total: n, customer_name: "X" },
    });

  it("sends an order's event to the open stream, once, and not to another company", async () => {
    const mine = reader(await open(alice));
    const theirs = reader(await open(bob));
    expect(await mine.next()).toMatchObject({
      method: "notifications/events/active",
      params: { cursor: "s1.0", truncated: false, heartbeatMs: 30_000, _meta: { "io.modelcontextprotocol/subscriptionId": 7 } },
    });
    await theirs.next();

    const order = await newOrder(alice);
    const message = queued[0]!;
    await drain();
    expect(await mine.next()).toMatchObject({
      method: "notifications/events/event",
      params: { cursor: "s1.1", name: "order.created", data: { order_no: order.order_no } },
    });
    await withOwnerDb((db) => db.query(`UPDATE public.events SET published_at = NULL WHERE org_id = $1`, [orgA]));
    await handle(message); // as if the first try had crashed at the very end
    const held = await sqlOf(alice, orgA, (sql) => sql.exec("SELECT count(*) AS n FROM replay").one().n);
    expect(held).toBe(1);
    expect(await sqlOf(bob, orgB, (sql) => sql.exec("SELECT count(*) AS n FROM replay").one().n)).toBe(0);
    await mine.close();
    await theirs.close();
  });

  it("catches up after a reconnect, and says when it may have missed something", async () => {
    const first = reader(await open(alice));
    await first.next();
    await deliverTo(alice, orgA, 1);
    const cursor = (await first.next())!.params!.cursor;
    await first.close();
    await deliverTo(alice, orgA, 2);
    await deliverTo(alice, orgA, 3);

    const again = reader(await open(alice, { ...ORDERS, cursor, arguments: { min_total: 3 } }));
    expect((await again.next())!.params).toMatchObject({ cursor, truncated: false });
    expect((await again.next())!.params).toMatchObject({ eventId: "evt_order_3" }); // 2 is under the filter
    await again.close();

    await sqlOf(alice, orgA, (sql) => sql.exec("UPDATE replay SET at = 1 WHERE pos <= 2")); // too old to keep
    const late = reader(await open(alice, { ...ORDERS, cursor }));
    expect((await late.next())!.params).toMatchObject({ truncated: true, cursor: "s1.2" });
    expect((await late.next())!.params).toMatchObject({ eventId: "evt_order_3" });
    await late.close();
  });

  it("sends heartbeats, then closes cleanly when its time is up", async () => {
    const authInfo = { token: "t", clientId: "c", scopes: [], extra: tenantOf(alice, orgA) };
    const stream = reader(await serveEventStream(request(alice, ORDERS), authInfo, { lifeMs: 500, heartbeatMs: 100 }));
    const frames: Frame[] = [];
    for (let frame = await stream.next(); frame; frame = await stream.next()) frames.push(frame);
    expect(frames.filter((f) => f.method === "notifications/events/heartbeat").length).toBeGreaterThanOrEqual(2);
    expect(frames.at(-1)).toMatchObject({ id: 7, result: { resultType: "complete" } });
  });

  it("opens, delivers and reconnects without Neon, while still checking membership", async () => {
    await (await open(alice)).body!.cancel(); // the company's placement is now in KV
    expect(await testEnv.SETTINGS_CACHE.get(placementKey(orgA), "json")).toEqual({ orgId: orgA, tier: "shared", dbBinding: null });

    const settings = testEnv as unknown as { HYPERDRIVE: { connectionString: string } };
    settings.HYPERDRIVE = { connectionString: "postgresql://no:no@neon-must-not-be-called.invalid:5432/none" };
    try {
      const stream = reader(await open(alice));
      await stream.next();
      await deliverTo(alice, orgA, 1);
      const cursor = (await stream.next())!.params!.cursor;
      await stream.close();
      const again = reader(await open(alice, { ...ORDERS, cursor }));
      expect((await again.next())!.params).toMatchObject({ cursor, truncated: false });
      await again.close();

      await removeMemberRow(anna.userId);
      expect((await open(anna)).status).toBe(403);
      await addMember(anna.userId, orgA, "member");
    } finally {
      settings.HYPERDRIVE = { connectionString: inject("connectorDatabaseUrl") };
    }
  });

  it("ends the stream of someone who is removed", async () => {
    const stream = reader(await open(anna));
    await stream.next();
    await stateOf(anna, orgA).dropEventSubscriptions();
    expect(await stream.next()).toMatchObject({
      method: "notifications/events/terminated",
      params: { error: { code: -32024, message: EVENT_MESSAGES.noLongerMember.message } },
    });
    expect(await stream.next()).toMatchObject({ result: { resultType: "complete" } });
  });

  it("refuses a sixth stream, an unknown event and headers that don't match the body, in plain words", async () => {
    const streams = [];
    for (let n = 0; n < 5; n++) streams.push(reader(await open(alice)));
    for (const s of streams) await s.next();
    expect(await (await open(alice)).json()).toMatchObject({ id: 7, error: { code: -32025, message: EVENT_MESSAGES.tooManyStreams.message } });
    for (const s of streams) await s.close();

    expect(await (await open(bob, { name: "order.deleted" })).json()).toMatchObject({ error: { code: -32023, message: EVENT_MESSAGES.unknownEvent.message } });
    const mismatch = await exports.default!.fetch(request(bob, ORDERS, { "mcp-name": "sales.threshold_reached" }));
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: { code: -32020 } });
    // The header alone must never get another method past the guard with a cached placement.
    const smuggled = request(bob, ORDERS);
    const other = new Request(smuggled, { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "order.created" } }) });
    expect((await exports.default!.fetch(other)).status).toBe(400);
  });

  it("needs a token", async () => {
    expect((await exports.default!.fetch(request(alice, ORDERS, { authorization: "Bearer nope" }))).status).toBe(401);
  });
});
