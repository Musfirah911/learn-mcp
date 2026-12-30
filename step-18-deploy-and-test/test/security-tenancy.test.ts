import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { insertImport } from "../src/imports/store";
import { insertReport } from "../src/reports/store";
import { userStateFor } from "../src/state/stub";
import type { UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant/keys";
import { asConnector, withOwnerDb } from "./db";
import { SECRET, fakeInternet } from "./event-helpers";
import { type RpcError, type ToolResult, orgIdOf, postRpc, postRpcRaw } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";
import { ALICE_CUSTOMER, ALICE_EMAIL, ALICE_ORDER_NO, ALICE_PRODUCT, type AliceIds, plantCompanies, showsAlice } from "./tenants";

// SECURITY.md R2: cross-tenant access, the gaps that test/tenancy/cross-tenant.test.ts and test/isolation.test.ts
// leave. Those two already cover orders, customers and cursors, resources and prompts, the settings cache keys,
// task IDs, removal, and queries with the WHERE clause removed. This file adds the other kinds of ID (reports,
// imports, drafts, event subscriptions), a company or user slipped into the input of every tool, the names of
// Durable Objects and every KV key, and the Hyperdrive caching switch. The skills list and read as another
// company are in test/playbook.test.ts.
//
// Alice and Bob each own a company. Bob is a real admin of his own company, so what stops him is the company's
// boundary, not a missing role.

vi.setConfig({ testTimeout: 240_000 });

const testEnv = env as unknown as Env;
const FINAL = { extensions: { "io.modelcontextprotocol/events": {} } };
const HOOK = "https://hooks.example.com/tenancy";
const UNKNOWN_HOOK = "https://hooks.example.com/nobody-uses-this";

let alice: SignedInUser;
let bob: SignedInUser;
let aliceOrg: string;
let bobOrg: string;
let aliceIds: AliceIds;
const ALICE_REPORT = crypto.randomUUID();
const ALICE_IMPORT = crypto.randomUUID();

const text = (result: ToolResult | undefined) => result?.content[0]?.text ?? "";
type Reply = { status: number; body: { result?: ToolResult; error?: RpcError } };
const callRaw = (user: SignedInUser, name: string, args: Record<string, unknown>): Promise<Reply> =>
  postRpcRaw<ToolResult>("tools/call", { name, arguments: args }, name, user.accessToken);
const call = (user: SignedInUser, name: string, args: Record<string, unknown>): Promise<Reply> =>
  postRpc<ToolResult>("tools/call", { name, arguments: args }, name, user.accessToken);
/** What a reply says, whether it came as a tool result or a protocol error. */
const sayings = (reply: Reply) => (reply.body.error ? `error ${reply.body.error.code}: ${reply.body.error.message}` : `${reply.body.result?.isError ? "error: " : ""}${text(reply.body.result)}`);
const refused = (reply: Reply) => reply.body.error !== undefined || reply.body.result?.isError === true;
/** The text with what the caller typed taken out: a reply may repeat their own filter or name, and whatever is left must not show the other company. */
const withoutTyped = (text: string, ...typed: string[]) => typed.reduce((rest, value) => rest.split(value).join(""), text);

/** Rows each kind of write would add, in one company, as the connector under row-level security. */
const rowCounts = (orgId: string) =>
  asConnector(orgId, async (db) => {
    const one = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0]!.n;
    return {
      orders: await one(`SELECT count(*)::int AS n FROM public.orders`),
      imports: await one(`SELECT count(*)::int AS n FROM public.imports`),
      reports: await one(`SELECT count(*)::int AS n FROM public.sales_reports`),
      customers: await one(`SELECT count(*)::int AS n FROM public.customers`),
    };
  });

/** The one row a table holds for an ID, as JSON, so "unchanged" is a plain comparison. */
const rowOf = (orgId: string, table: "sales_reports" | "imports", idColumn: "report_id" | "import_id", id: string) =>
  asConnector(orgId, async (db) => JSON.stringify((await db.query(`SELECT * FROM public.${table} WHERE ${idColumn} = $1`, [id])).rows));

beforeAll(async () => {
  alice = await signInWithOAuth("tenancy-alice@example.com");
  bob = await signInWithOAuth("tenancy-bob@example.com");
  aliceOrg = await orgIdOf(alice.userId);
  bobOrg = await orgIdOf(bob.userId);
  expect(aliceOrg).not.toBe(bobOrg);
  aliceIds = await plantCompanies(aliceOrg, bobOrg);

  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    try {
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [aliceOrg]);
      await insertReport(db, aliceOrg, { reportId: ALICE_REPORT, createdBy: alice.userId, year: 2025 });
      await insertImport(db, aliceOrg, { importId: ALICE_IMPORT, createdBy: alice.userId, totalRows: 3 });
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => {});
      throw error;
    }
  });
});

afterEach(() => void vi.restoreAllMocks());

// ------------------------------------------------------- swapped IDs

describe("Bob sends Alice's IDs, and gets the reply a made-up ID gets", () => {
  it("has set up what it needs (positive control: Alice's rows exist, in Alice's company only)", async () => {
    expect(await rowOf(aliceOrg, "sales_reports", "report_id", ALICE_REPORT)).not.toBe("[]");
    expect(await rowOf(aliceOrg, "imports", "import_id", ALICE_IMPORT)).not.toBe("[]");
    expect(await rowOf(bobOrg, "sales_reports", "report_id", ALICE_REPORT)).toBe("[]");
    expect(await rowOf(bobOrg, "imports", "import_id", ALICE_IMPORT)).toBe("[]");
  });

  const aboutReport = [
    ["get_report_status", (id: string) => ({ report_id: id })],
    ["approve_report", (id: string) => ({ report_id: id })],
    ["cancel_sales_report", (id: string) => ({ report_id: id })],
  ] as const;

  it.each(aboutReport)("%s: Alice's report ID is 'not found' to Bob, word for word like a made-up one", async (tool, args) => {
    const before = await rowOf(aliceOrg, "sales_reports", "report_id", ALICE_REPORT);
    const counts = { alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) };

    const madeUp = crypto.randomUUID();
    const swapped = await call(bob, tool, args(ALICE_REPORT));
    const invented = await call(bob, tool, args(madeUp));
    // The reply may repeat the ID it was given; nothing else in it may differ.
    expect(sayings(swapped).replaceAll(ALICE_REPORT, "<id>")).toBe(sayings(invented).replaceAll(madeUp, "<id>"));
    expect(showsAlice(JSON.stringify(swapped.body))).toBe(false);

    expect(await rowOf(aliceOrg, "sales_reports", "report_id", ALICE_REPORT)).toBe(before);
    expect({ alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) }).toEqual(counts);
  });

  it("get_import_status: Alice's import ID is 'not found' to Bob, like a made-up one, and Alice still sees it", async () => {
    const before = await rowOf(aliceOrg, "imports", "import_id", ALICE_IMPORT);
    const madeUp = crypto.randomUUID();
    const swapped = await call(bob, "get_import_status", { import_id: ALICE_IMPORT });
    const invented = await call(bob, "get_import_status", { import_id: madeUp });
    expect(sayings(swapped).replaceAll(ALICE_IMPORT, "<id>")).toBe(sayings(invented).replaceAll(madeUp, "<id>"));

    const own = await call(alice, "get_import_status", { import_id: ALICE_IMPORT });
    expect(sayings(own).replaceAll(ALICE_IMPORT, "<id>")).not.toBe(sayings(invented).replaceAll(madeUp, "<id>"));
    expect(await rowOf(aliceOrg, "imports", "import_id", ALICE_IMPORT)).toBe(before);
  });

  it("orders and customers: Alice's number, name, email, product and internal IDs find nothing for Bob", async () => {
    const asks: Record<string, unknown>[] = [
      { customer: ALICE_CUSTOMER },
      { customer: ALICE_EMAIL },
      { customer: aliceIds.customerId },
      { product: ALICE_PRODUCT },
      { product: aliceIds.productId },
      { customer: ALICE_ORDER_NO },
      { product: ALICE_ORDER_NO },
    ];
    for (const ask of asks) {
      const reply = await call(bob, "list_orders", ask);
      // The reply's heading repeats the filter Bob typed ("customer contains …"), which holds the marker because he typed it.
      expect(showsAlice(withoutTyped(JSON.stringify(reply.body), ...(Object.values(ask) as string[]))), JSON.stringify(ask)).toBe(false);
    }
    // Writing against Alice's customer or product is refused as if they didn't exist, and nothing is written anywhere.
    const counts = { alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) };
    const order = await call(bob, "create_order", { customer: ALICE_EMAIL, items: [{ product: ALICE_PRODUCT, quantity: 1 }] });
    expect(refused(order)).toBe(true);
    // "No order was created: no customer "<what Bob typed>" was found": his own email quoted back, nothing from Alice's rows.
    expect(sayings(order)).toMatch(/No order was created: no customer .* was found/);
    expect(showsAlice(withoutTyped(sayings(order), ALICE_EMAIL, ALICE_PRODUCT))).toBe(false);
    // add_to_draft never reads the database (the customer is checked only on submit), so it echoes back exactly
    // what Bob typed, which holds Alice's marker because Bob typed it. Nothing else may come back with it.
    const draft = await call(bob, "add_to_draft", { customer: ALICE_EMAIL, product: ALICE_PRODUCT, quantity: 1 });
    expect(draft.body.result?.structuredContent, sayings(draft)).toMatchObject({
      customer: ALICE_EMAIL,
      items: [{ product: ALICE_PRODUCT, quantity: 1 }],
      item_count: 1,
    });
    // Bob's own draft must not linger into the draft test below.
    await call(bob, "clear_draft", {});
    expect({ alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) }).toEqual(counts);
  });

  it("a draft is the user's own: Alice's is invisible to Bob, and Bob's edits never reach it", async () => {
    await call(alice, "add_to_draft", { customer: ALICE_EMAIL, product: ALICE_PRODUCT, quantity: 2 });
    const mine = await call(alice, "view_draft", {});
    expect(JSON.stringify(mine.body)).toContain(ALICE_PRODUCT); // positive control

    const theirs = await call(bob, "view_draft", {});
    expect(showsAlice(JSON.stringify(theirs.body))).toBe(false);

    await call(bob, "clear_draft", {});
    expect(JSON.stringify((await call(alice, "view_draft", {})).body)).toContain(ALICE_PRODUCT);
    await call(alice, "clear_draft", {});
  });
});

describe("Bob can't reach or end Alice's event subscription by giving its URL", () => {
  const subscriptionsOf = (user: SignedInUser, orgId: string) =>
    runInDurableObject(userStateFor({ orgId, userId: user.userId }), (_o: UserState, state) => state.storage.sql.exec("SELECT count(*) AS n FROM subscriptions").one().n as number);
  const subscribe = (user: SignedInUser, secret = SECRET) =>
    postRpc<{ id: string }>("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: HOOK, secret } }, "order.created", user.accessToken, FINAL);
  const unsubscribe = (user: SignedInUser, url: string) =>
    postRpc("events/unsubscribe", { name: "order.created", delivery: { url } }, "order.created", user.accessToken, FINAL);

  it("keeps each user's subscriptions in that user's own object, so Bob's unsubscribe ends only Bob's", async () => {
    fakeInternet({});
    const mine = await subscribe(alice);
    expect(mine.body.error, JSON.stringify(mine.body.error)).toBeUndefined();
    expect(await subscriptionsOf(alice, aliceOrg)).toBe(1);

    // The same URL from Bob is Bob's own subscription, under a different ID.
    const theirs = await subscribe(bob);
    expect(theirs.body.error, JSON.stringify(theirs.body.error)).toBeUndefined();
    expect(theirs.body.result!.id).not.toBe(mine.body.result!.id);
    expect(await subscriptionsOf(bob, bobOrg)).toBe(1);

    const gone = await unsubscribe(bob, HOOK);
    expect(gone.body.error).toBeUndefined();
    expect(await subscriptionsOf(bob, bobOrg)).toBe(0);
    expect(await subscriptionsOf(alice, aliceOrg)).toBe(1);

    // Ending a subscription Bob doesn't have answers as it does for any URL, and touches nothing of Alice's.
    // Compared without the JSON-RPC id, which is new on every request.
    const none = await unsubscribe(bob, UNKNOWN_HOOK);
    const again = await unsubscribe(bob, HOOK);
    const answer = (reply: { body: { result?: unknown; error?: unknown } }) => JSON.stringify({ result: reply.body.result, error: reply.body.error });
    expect(answer(again)).toBe(answer(none));
    expect(await subscriptionsOf(alice, aliceOrg)).toBe(1);

    await unsubscribe(alice, HOOK);
    expect(await subscriptionsOf(alice, aliceOrg)).toBe(0);
  });
});

// ------------------------------------------- a company or user in the input

describe("a company or user slipped into any tool's input is refused", () => {
  const INJECTED = ["org_id", "orgId", "organization_id", "organizationId", "company", "company_id", "tenant", "tenant_id", "user_id", "userId"];
  const values = () => Object.fromEntries(INJECTED.map((key) => [key, key.toLowerCase().includes("user") ? alice.userId : aliceOrg]));
  let tools: { name: string }[] = [];

  beforeAll(async () => {
    const { body } = await postRpc<{ tools: { name: string }[] }>("tools/list", {}, undefined, bob.accessToken);
    tools = body.result!.tools;
  });

  it("refuses every tool that is given all of them, and writes nothing", async () => {
    expect(tools.length).toBeGreaterThan(25);
    const counts = { alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) };
    for (const { name } of tools) {
      const reply = await callRaw(bob, name, values());
      expect(refused(reply), name).toBe(true);
      expect(sayings(reply), name).toMatch(/unrecognized key/i);
      expect(showsAlice(sayings(reply)), name).toBe(false);
    }
    expect({ alice: await rowCounts(aliceOrg), bob: await rowCounts(bobOrg) }).toEqual(counts);
  });

  // With every other argument right, so the extra key is the only thing wrong, one key at a time.
  const readTools: [string, Record<string, unknown>][] = [
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "month" }],
    ["answer_business_question", { question: "top_customers" }],
    ["list_company_members", {}],
    ["get_company_settings", {}],
    ["describe_schema", {}],
    ["view_draft", {}],
  ];

  it.each(readTools)("%s: the right arguments plus any one injected key are refused, never answered from Alice's company", async (name, args) => {
    // Without the injected key, the same call is answered (so the refusal below is because of the key).
    const baseline = await callRaw(bob, name, args);
    expect(refused(baseline), `${name}: ${sayings(baseline)}`).toBe(false);
    for (const key of INJECTED) {
      const reply = await callRaw(bob, name, { ...args, [key]: values()[key] });
      expect(refused(reply), `${name} with ${key}: ${sayings(reply)}`).toBe(true);
      expect(showsAlice(JSON.stringify(reply.body)), `${name} with ${key}`).toBe(false);
    }
  });
});

// ------------------------------------------- names, keys and Hyperdrive

describe("every name and key built for a company stays inside that company", () => {
  it("object names: a user's name is under their company, and no two users' names meet", () => {
    const names = {
      aliceUser: tenantObjectName({ orgId: aliceOrg, userId: alice.userId }),
      bobUser: tenantObjectName({ orgId: bobOrg, userId: bob.userId }),
      aliceCompany: tenantObjectName({ orgId: aliceOrg, userId: alice.userId }, "company"),
      bobCompany: tenantObjectName({ orgId: bobOrg, userId: bob.userId }, "company"),
    };
    expect(new Set(Object.values(names)).size).toBe(4);
    expect(names.aliceUser.startsWith(`org:${aliceOrg}:`)).toBe(true);
    expect(names.bobUser.startsWith(`org:${bobOrg}:`)).toBe(true);
    expect(names.bobUser).not.toContain(aliceOrg);
    expect(names.bobCompany).not.toContain(aliceOrg);
    // The same user ID in two companies is two objects: a user ID alone never names one.
    expect(tenantObjectName({ orgId: aliceOrg, userId: bob.userId })).not.toBe(names.bobUser);
  });

  it("object names: a part that tries to leave its company is refused", () => {
    // "org:x" (the company object) next to "org:x:user:y" (a user's) is why a ':' inside a part must not pass.
    expect(() => tenantObjectName({ orgId: `${aliceOrg}:user:${alice.userId}`, userId: "x" }, "company")).toThrow();
    expect(() => tenantObjectName({ orgId: "org", userId: `${bob.userId}:x` })).toThrow();
    expect(() => tenantObjectName({ orgId: "", userId: bob.userId })).toThrow();
    expect(() => tenantObjectName({ orgId: aliceOrg, userId: "" })).toThrow();
    expect(() => tenantObjectName({ orgId: "a".repeat(129), userId: "u" })).toThrow();
    // The company's own name doesn't use the user, so a service identity (service:<job>) can't pick a user object.
    expect(() => tenantObjectName({ orgId: aliceOrg, userId: "service:event-fanout" }, "user")).toThrow();
  });

  it("KV keys: every key is org:<one company>:<what>, holds only that company's values, and Bob's never name Alice", async () => {
    // Fill the cache the ways the server does: settings and playbook reads, for both companies.
    for (const user of [alice, bob]) {
      await call(user, "get_company_settings", {});
      await call(user, "update_company_playbook", { monthly_revenue_target: user === alice ? 1111 : 2222 });
    }
    const { keys } = await testEnv.SETTINGS_CACHE.list();
    const names = keys.map((k) => k.name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const [prefix, orgId, ...rest] = name.split(":");
      expect(prefix, name).toBe("org");
      expect([aliceOrg, bobOrg], name).toContain(orgId);
      expect(rest.length, name).toBeGreaterThanOrEqual(1);
      const raw = await testEnv.SETTINGS_CACHE.get(name);
      const other = orgId === aliceOrg ? bobOrg : aliceOrg;
      // A value cached for one company never names the other, and, where it says whose it is, says this one.
      if (raw) {
        expect(raw, name).not.toContain(other);
        const value = JSON.parse(raw) as { orgId?: string };
        if (value.orgId !== undefined) expect(value.orgId, name).toBe(orgId);
      }
    }
    expect(names.some((n) => n.startsWith(`org:${aliceOrg}:`))).toBe(true);
    expect(names.some((n) => n.startsWith(`org:${bobOrg}:`))).toBe(true);
  });
});

describe("Hyperdrive caching is off", () => {
  // A cached query result is shared by everyone who sends the same SQL text, so one company's rows could answer
  // another's query. The Worker can't read its own Hyperdrive config, so this reads the script that creates it.
  const script = inject("hyperdriveScript");

  it("creates the configuration with query caching disabled, and never enables it", () => {
    expect(script).toContain("caching: { disabled: true }");
    expect(script).not.toMatch(/disabled:\s*false/);
    expect(script).not.toMatch(/maxAge|staleWhileRevalidate/);
  });

  it("holds no connection string of its own", () => {
    expect(script).not.toMatch(/postgres(?:ql)?:\/\/[^\s"'`]*:[^\s"'`@]+@/);
  });
});
