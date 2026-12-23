import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { forTenant } from "../src/db/client";
import { type EventMessage, handleEventMessage } from "../src/events/consumer";
import type { EventWork } from "../src/events/schema";
import { type QueueMessage, handleImportBatch } from "../src/imports/consumer";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../src/imports/schema";
import { insertReport, readReport } from "../src/reports/store";
import { ANSWER_NOT_ALLOWED, CANCEL_NOT_ALLOWED, cancelOpenReport, isOpen } from "../src/reports/tasks";
import { whoMayPublish } from "../src/reports/workflow";
import { TenantContextSchema } from "../src/tenant/context";
import { resolveForWork } from "../src/tenant/resolve";
import { SERVICE_JOBS, ServiceScopeError, serviceIdentity, serviceWork } from "../src/tenant/service";
import { asConnector, withOwnerDb } from "./db";
import { SECRET, fakeInternet } from "./event-helpers";
import { callToolAs, orgIdOf, postRpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// SECURITY.md R11: stale authority in background work.
//
// Work that runs later, for a person, must read that person's CURRENT membership and role from D1 right before
// each consequential action, not rely on a read made earlier. The "mid-run" tests below change a person's
// membership in the gap between the check the code used to make and the write it makes: `watchRoleReads` runs
// the change right after the first read of that person's role. A code path that reads only once would act on
// the old role; the paths under test read again, so they stop.
//
// Work that runs for no person (the dead-letter consumers, the event fan-out, the daily sweep, the report's
// recorder) runs under its own service identity, with the few actions its job needs, and says so in the log.

// Many calls to Neon per test, and each one crosses the internet.
vi.setConfig({ testTimeout: 240_000 });

const testEnv = env as unknown as Env;
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";
const URL_A = "https://hooks.example.com/a";
const FINAL = { extensions: { "io.modelcontextprotocol/events": {} } };

const setRole = (userId: string, role: "admin" | "member") =>
  testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ?`).bind(role, userId).run();
const removeMemberRow = (userId: string) => testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(userId).run();

/** A user with their own company, holding the demo customers, products and orders. */
async function adminWithCompany(email: string): Promise<{ user: SignedInUser; orgId: string }> {
  const user = await signInWithOAuth(email);
  const orgId = await orgIdOf(user.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));
  return { user, orgId };
}

/** A second user in an existing company, and in that company only, with the role given. */
async function joinAs(email: string, orgId: string, role: "admin" | "member"): Promise<SignedInUser> {
  const first = await signInWithOAuth(email);
  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(first.userId),
    testEnv.AUTH_DB
      .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), orgId, first.userId, role, new Date().toISOString()),
  ]);
  return signInWithOAuth(email);
}

/**
 * An env whose AUTH_DB behaves as the real one, except that right after the FIRST read of one person's role it
 * runs `change` (a demotion, a removal). Whatever the code under test does next sees the changed membership;
 * whatever it decided from that first read is out of date. `reads()` says how often that person's role was read.
 */
function watchRoleReads(userId: string, change: () => Promise<unknown>): { env: Env; reads: () => number } {
  const real = testEnv.AUTH_DB;
  let reads = 0;
  const isRoleRead = (sql: string) => sql.includes(`FROM "member" WHERE "userId" = ? AND "organizationId" = ?`);
  const watched = {
    prepare(sql: string) {
      const statement = real.prepare(sql);
      return {
        bind(...args: unknown[]) {
          const bound = statement.bind(...args);
          if (!isRoleRead(sql) || args[0] !== userId) return bound;
          return {
            first: async (...rest: unknown[]) => {
              const row = await (bound.first as (...a: unknown[]) => Promise<unknown>)(...rest);
              reads++;
              if (reads === 1) await change();
              return row;
            },
          };
        },
      };
    },
    batch: (statements: D1PreparedStatement[]) => real.batch(statements),
    exec: (query: string) => real.exec(query),
  } as unknown as D1Database;
  const proxy = new Proxy(testEnv, { get: (target, key) => (key === "AUTH_DB" ? watched : Reflect.get(target, key)) });
  return { env: proxy as Env, reads: () => reads };
}

/** Log lines written while `run` runs, parsed. */
async function logsDuring(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    try {
      lines.push(JSON.parse(String(args[0])) as Record<string, unknown>);
    } catch {
      // Not one of ours.
    }
  });
  await run();
  return lines;
}

afterEach(() => void vi.restoreAllMocks());

// ------------------------------------------------------------------- imports

type Delivery = QueueMessage & { acked: boolean; retried: boolean };
const delivery = (body: unknown): Delivery => {
  const d: Delivery = { body, acked: false, retried: false, ack: () => void (d.acked = true), retry: () => void (d.retried = true) };
  return d;
};
async function deliver(bodies: unknown[], queue = IMPORT_QUEUE, withEnv: Env = testEnv): Promise<Delivery[]> {
  const messages = bodies.map(delivery);
  await handleImportBatch({ queue, messages }, withEnv);
  return messages;
}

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
const orderLines = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `IMP-${prefix}-${String(i + 1).padStart(3, "0")},2024-03-05,${AL_NOOR},${DRILL},2,80.00`);

/** What an import wrote and how it stands, read as the connector under row-level security. */
const importState = (orgId: string, importId: string) =>
  asConnector(orgId, async (db) => {
    const orders = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.orders WHERE order_no LIKE 'IMP-%'`);
    const rows = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.import_rows WHERE import_id = $1`, [importId]);
    const imp = await db.query<{ status: string; status_reason: string | null }>(
      `SELECT status, status_reason FROM public.imports WHERE import_id = $1`,
      [importId],
    );
    return { orders: orders.rows[0]!.n, rows: rows.rows[0]!.n, status: imp.rows[0]?.status, reason: imp.rows[0]?.status_reason ?? null };
  });

describe("an import re-reads the starter's role right before it writes", () => {
  it("imports normally when nothing changes, and logs the person as the actor (the check isn't over-strict)", async () => {
    const { user, orgId } = await adminWithCompany("authority-import-control@example.com");
    const { importId, messages } = await startImport(user, orderLines("C", 3));
    const watch = watchRoleReads(user.userId, async () => {});
    const logs = await logsDuring(() => deliver(messages, IMPORT_QUEUE, watch.env));

    expect(await importState(orgId, importId)).toMatchObject({ orders: 3, rows: 3, status: "queued" });
    // Read once to resolve the work, and once again right before the write.
    expect(watch.reads()).toBeGreaterThanOrEqual(2);
    const line = logs.find((l) => l.event === "import_message");
    expect(line).toMatchObject({ outcome: "imported", userId: user.userId, actor: `user:${user.userId}` });
  });

  it("writes nothing for an admin demoted between the first check and the write", async () => {
    const { user, orgId } = await adminWithCompany("authority-import-demote@example.com");
    const { importId, messages } = await startImport(user, orderLines("D", 3));
    const watch = watchRoleReads(user.userId, () => setRole(user.userId, "member"));
    const [handled] = await deliver(messages, IMPORT_QUEUE, watch.env);

    expect(handled).toMatchObject({ acked: true, retried: false });
    const after = await importState(orgId, importId);
    expect(after).toMatchObject({ orders: 0, rows: 0, status: "refused" });
    expect(after.reason).toMatch(/no longer an admin of the company/);
  });

  it("writes nothing for a member removed between the first check and the write", async () => {
    const { user, orgId } = await adminWithCompany("authority-import-remove@example.com");
    const { importId, messages } = await startImport(user, orderLines("R", 3));
    const watch = watchRoleReads(user.userId, () => removeMemberRow(user.userId));
    await deliver(messages, IMPORT_QUEUE, watch.env);

    const after = await importState(orgId, importId);
    expect(after).toMatchObject({ orders: 0, rows: 0, status: "refused" });
    expect(after.reason).toMatch(/no longer a member of the company/);
  });
});

describe("the import dead-letter consumer acts for no one", () => {
  it("runs as service:import-dlq, naming the starter only as startedBy, and never touches an import that was stopped", async () => {
    const { user, orgId } = await adminWithCompany("authority-dlq@example.com");
    const { importId, messages } = await startImport(user, orderLines("L", 3));
    await setRole(user.userId, "member");
    await deliver(messages); // refused: the starter is no longer an admin
    expect(await importState(orgId, importId)).toMatchObject({ status: "refused", rows: 0 });

    const logs = await logsDuring(() => deliver(messages, IMPORT_DLQ));
    const line = logs.find((l) => l.event === "import_message" && l.queue === IMPORT_DLQ);
    expect(line).toMatchObject({ actor: "service:import-dlq", startedBy: user.userId, orgId, outcome: "import_stopped" });
    // The person is not named as the one who did it.
    expect(line).not.toHaveProperty("userId");
    // The stopped import was left exactly as it was: no failed rows were added to it.
    expect(await importState(orgId, importId)).toMatchObject({ status: "refused", rows: 0 });
  });

  it("marks the rows of a live import failed, still as the service", async () => {
    const { user, orgId } = await adminWithCompany("authority-dlq-live@example.com");
    const { importId, messages } = await startImport(user, orderLines("M", 3));
    const logs = await logsDuring(() => deliver(messages, IMPORT_DLQ));

    expect(logs.find((l) => l.event === "import_message")).toMatchObject({ actor: "service:import-dlq", outcome: "marked_failed" });
    expect(await importState(orgId, importId)).toMatchObject({ orders: 0, rows: 3 });
  });
});

// ------------------------------------------------------------------ identity

describe("service identities", () => {
  it("lets a job do only the actions on its own list", () => {
    const dlq = serviceIdentity("import-dlq", { userId: "someone" });
    expect(dlq.actor).toBe("service:import-dlq");
    expect(() => dlq.allow("mark_import_rows_failed")).not.toThrow();
    // Anything else, including every write an ordinary user could make, is refused.
    for (const action of ["publish_event", "create_order", "remove_member", "update_company_settings", "record_report_stop"]) {
      expect(() => (dlq.allow as (a: string) => void)(action), action).toThrow(ServiceScopeError);
    }
    // The recorder can't publish a report, and the sweep can't mark an event published.
    expect(() => (serviceIdentity("report-recorder", { userId: "x" }).allow as (a: string) => void)("publish_report")).toThrow(ServiceScopeError);
    expect(() => (serviceIdentity("event-sweep", { userId: "x" }).allow as (a: string) => void)("mark_event_published")).toThrow(ServiceScopeError);
  });

  it("gives no job a name that sounds like a business write", () => {
    for (const [job, actions] of Object.entries(SERVICE_JOBS)) {
      for (const action of actions) expect(action, job).not.toMatch(/order|member|setting|playbook|invite|policy/);
    }
  });

  it("gives the company's database context to a job without reading anyone's membership", async () => {
    const { user, orgId } = await adminWithCompany("authority-service@example.com");
    const envelope = { orgId, userId: user.userId, requestId: crypto.randomUUID() };
    await removeMemberRow(user.userId);

    // The person is gone: work done for them stops...
    expect(await resolveForWork(testEnv, envelope)).toMatchObject({ role: null });
    // ...but a job that acts for no one still gets the company's database, as its own identity.
    const work = await serviceWork(testEnv, envelope, "event-sweep");
    expect("refused" in work).toBe(false);
    if ("refused" in work) return;
    expect(work).toMatchObject({ actor: "service:event-sweep", startedBy: user.userId });
    expect(work.company).toMatchObject({ orgId, userId: "service:event-sweep", role: "member", tier: "shared" });
  });

  it("refuses a company that isn't in the catalog", async () => {
    const work = await serviceWork(testEnv, { orgId: "org_does_not_exist", userId: "u", requestId: crypto.randomUUID() }, "event-fanout");
    expect("refused" in work).toBe(true);
  });
});

// -------------------------------------------------------------------- reports

describe("a report is cancelled or published only by someone who still has the right", () => {
  let orgId: string;
  let starter: SignedInUser; // a member, who starts reports
  let admin: SignedInUser; // an admin who is not the starter

  beforeAll(async () => {
    const first = await adminWithCompany("authority-report-admin@example.com");
    orgId = first.orgId;
    admin = first.user;
    starter = await joinAs("authority-report-starter@example.com", orgId, "member");
  });

  /** A report that is still going, started by `by` (a member by default). */
  async function openReport(by: SignedInUser = starter): Promise<NonNullable<Awaited<ReturnType<typeof readReport>>>> {
    const reportId = crypto.randomUUID();
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await insertReport(db, orgId, { reportId, createdBy: by.userId, year: 2025 });
      await db.query("COMMIT");
    });
    const report = await asConnector(orgId, (db) => readReport(db, orgId, by.userId, reportId));
    expect(report && isOpen(report)).toBe(true);
    return report!;
  }

  /** What the guard would have handed the handler at the start of the request: the role it read THEN. */
  const contextFor = (user: SignedInUser, role: "admin" | "member") =>
    TenantContextSchema.parse({ orgId, userId: user.userId, role, tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });
  const stillOpen = async (reportId: string, as: SignedInUser) =>
    isOpen((await asConnector(orgId, (db) => readReport(db, orgId, as.userId, reportId)))!);

  it("refuses a cancel from an admin who was demoted after the guard read their role, and changes nothing", async () => {
    const report = await openReport();
    await setRole(admin.userId, "member");
    try {
      const staleAdmin = contextFor(admin, "admin");
      expect(await cancelOpenReport(testEnv, staleAdmin, report, { tool: "cancel_sales_report" })).toBe("not_allowed");
      expect(await stillOpen(report.reportId, admin)).toBe(true);
    } finally {
      await setRole(admin.userId, "admin");
    }
  });

  it("refuses a cancel from the starter who was removed after the guard read their membership", async () => {
    const gone = await joinAs("authority-report-gone@example.com", orgId, "member");
    const report = await openReport(gone);
    await removeMemberRow(gone.userId);

    expect(await cancelOpenReport(testEnv, contextFor(gone, "member"), report, { method: "tasks/cancel" })).toBe("not_allowed");
    expect(await stillOpen(report.reportId, gone)).toBe(true);
  });

  it("says so in plain words", () => {
    expect(CANCEL_NOT_ALLOWED).toMatch(/no longer allowed to cancel/);
    expect(CANCEL_NOT_ALLOWED).toMatch(/nothing was changed/);
    expect(ANSWER_NOT_ALLOWED).toBe("You are no longer a member of this company, so your answer wasn't passed on. Nothing was changed.");
  });

  describe("publishing reads both people again, inside the publish step", () => {
    const approval = { success: true as const, data: { approverId: "" } };
    const envelope = () => ({ orgId, userId: starter.userId, requestId: crypto.randomUUID() });

    it("names the approver when the starter is a member and the approver is an admin", async () => {
      expect(await whoMayPublish(testEnv, envelope(), { ...approval, data: { approverId: admin.userId } })).toEqual({ approverId: admin.userId });
    });

    it("refuses when the starter has left the company", async () => {
      const gone = await joinAs("authority-report-left@example.com", orgId, "member");
      await removeMemberRow(gone.userId);
      const result = await whoMayPublish(testEnv, { ...envelope(), userId: gone.userId }, { ...approval, data: { approverId: admin.userId } });
      expect(result).toMatchObject({ refusal: expect.stringMatching(/person who started it is no longer a member/) });
    });

    it("refuses when the approver was demoted AFTER the starter was checked, in the same call", async () => {
      const approver = await joinAs("authority-report-approver@example.com", orgId, "admin");
      // The change lands right after the starter's role is read: only a second, later read of the approver sees it.
      const watch = watchRoleReads(starter.userId, () => setRole(approver.userId, "member"));
      const result = await whoMayPublish(watch.env, envelope(), { ...approval, data: { approverId: approver.userId } });
      expect(result).toMatchObject({ refusal: expect.stringMatching(/person who approved it is no longer an admin/) });
    });

    it("refuses an approval that doesn't say who gave it", async () => {
      const result = await whoMayPublish(testEnv, envelope(), { success: false } as unknown as Parameters<typeof whoMayPublish>[2]);
      expect(result).toMatchObject({ refusal: expect.stringMatching(/didn't say who gave it/) });
    });
  });
});

// --------------------------------------------------------------------- events

describe("event delivery re-reads membership right before the request leaves", () => {
  let alice: SignedInUser; // admin
  let anna: SignedInUser; // member
  let orgA: string;
  let queued: EventWork[] = [];

  async function handle(body: unknown, queue = IMPORT_QUEUE, withEnv: Env = testEnv): Promise<void> {
    const message: EventMessage = { body, attempts: 1, ack: () => {}, retry: () => {} };
    await handleEventMessage(message, queue, withEnv);
  }
  const subscribe = (user: SignedInUser) =>
    postRpc("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: URL_A, secret: SECRET } }, "order.created", user.accessToken, FINAL);

  /** Alice saves an order, the event is fanned out, and the delivery message for `to` is returned. */
  async function deliveryFor(to: SignedInUser) {
    const order = await callToolAs(alice.accessToken, "create_order", { customer: AL_NOOR, items: [{ product: DRILL, quantity: 1 }] });
    expect(order.isError, order.content[0]?.text).toBeFalsy();
    const event = queued.shift()!;
    await handle(event);
    const message = queued.find((m) => m.kind === "delivery" && m.tenant.userId === to.userId);
    expect(message, "a delivery was queued for the subscriber").toBeDefined();
    return message!;
  }

  beforeAll(async () => {
    ({ user: alice, orgId: orgA } = await adminWithCompany("authority-events-alice@example.com"));
    anna = await joinAs("authority-events-anna@example.com", orgA, "member");
  });

  beforeEach(() => {
    queued = [];
    vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (sent) => {
      for (const message of sent) queued.push(message.body as EventWork);
      return {} as QueueSendBatchResponse;
    });
  });

  it("sends nothing to a member who left between the first check and the request", async () => {
    const net = fakeInternet({});
    expect((await subscribe(anna)).body.error).toBeUndefined();
    const message = await deliveryFor(anna);

    const watch = watchRoleReads(anna.userId, () => removeMemberRow(anna.userId));
    const logs = await logsDuring(() => handle(message, IMPORT_QUEUE, watch.env));

    expect(net.events()).toHaveLength(0);
    expect(logs.find((l) => l.event === "event_message")).toMatchObject({ kind: "delivery", outcome: "no_longer_a_member", actor: `user:${anna.userId}` });
  });

  it("still delivers to a member demoted at the same moment, because events are for every member, not only admins", async () => {
    const net = fakeInternet({});
    expect((await subscribe(alice)).body.error).toBeUndefined();
    const message = await deliveryFor(alice);

    const watch = watchRoleReads(alice.userId, () => setRole(alice.userId, "member"));
    try {
      await handle(message, IMPORT_QUEUE, watch.env);
      expect(net.events()).toHaveLength(1);
    } finally {
      await setRole(alice.userId, "admin");
    }
  });

  it("logs the fan-out, the sweep and the dead-letter consumer as their own service identities", async () => {
    const tenant = { orgId: orgA, userId: alice.userId, requestId: crypto.randomUUID() };
    const logs = await logsDuring(async () => {
      await handle({ v: 1, kind: "event", eventId: "evt_not_there", tenant });
      await handle({ v: 1, kind: "sweep", tenant });
      await handle({ v: 1, kind: "delivery", eventId: "evt_not_there", subscriptionId: "sub_not_there", tenant }, IMPORT_DLQ);
    });
    const lines = logs.filter((l) => l.event === "event_message");
    expect(lines.map((l) => l.actor)).toEqual(["service:event-fanout", "service:event-sweep", "service:event-dlq"]);
    for (const line of lines) {
      expect(line).toMatchObject({ orgId: orgA, startedBy: alice.userId });
      expect(line).not.toHaveProperty("userId");
    }
  });

  it("uses the company's own database for the fan-out, as the service, never as the person", async () => {
    const work = await serviceWork(testEnv, { orgId: orgA, userId: alice.userId, requestId: crypto.randomUUID() }, "event-fanout");
    if ("refused" in work) throw new Error("the company should resolve");
    // The service context can read the company's own rows through row-level security.
    const count = await forTenant(testEnv, work.company, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.customers`)).rows[0]!.n);
    expect(count).toBeGreaterThan(0);
  });
});
