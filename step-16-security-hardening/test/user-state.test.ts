import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state/stub";
import { TenantContextSchema } from "../src/tenant/context";
import { tenantObjectName } from "../src/tenant/keys";
import { DRAFT_TTL_MS, type UserState } from "../src/state/user-state";

const tenant = (orgId: string, userId: string) =>
  TenantContextSchema.parse({
    orgId,
    userId,
    role: "member",
    tier: "shared",
    dbBinding: null,
    requestId: crypto.randomUUID(),
  });

describe("UserState naming", () => {
  it("names the object from the company and the user", () => {
    expect(tenantObjectName(tenant("org-a", "u1"))).toBe("org:org-a:user:u1");
  });

  it("gives two companies with the same user ID two different objects", async () => {
    const a = userState(tenant("org-a", "same-user"));
    const b = userState(tenant("org-b", "same-user"));

    await a.addItem({ product: "Cordless Drill 18V", quantity: 2, customer: "Acme" });

    expect((await a.getDraft())?.items).toEqual([{ product: "Cordless Drill 18V", quantity: 2 }]);
    expect(await b.getDraft()).toBeNull();
  });

  it("gives the same user the same object on every call", async () => {
    await userState(tenant("org-c", "u1")).addItem({ product: "Hammer", quantity: 1 });
    const again = await userState(tenant("org-c", "u1")).getDraft();
    expect(again?.items).toEqual([{ product: "Hammer", quantity: 1 }]);
  });
});

describe("the draft's alarm", () => {
  const HOUR = 60 * 60_000;
  const alarmOf = (stub: ReturnType<typeof userState>) => runInDurableObject(stub, (_o: UserState, state) => state.storage.getAlarm());
  const sqlOf = <T>(stub: ReturnType<typeof userState>, run: (sql: SqlStorage) => T) =>
    runInDurableObject(stub, (_o: UserState, state) => run(state.storage.sql));
  /** Pretends the draft was last touched this long ago. */
  const ageDraft = (stub: ReturnType<typeof userState>, ms: number) =>
    sqlOf(stub, (sql) => sql.exec("UPDATE draft SET updated_at = ?", Date.now() - ms));

  it("is set a day after every change, and not set for an object with nothing to expire", async () => {
    const stub = userState(tenant("org-alarm", "sets"));
    expect(await alarmOf(stub)).toBeNull();
    await stub.addItem({ product: "Hammer", quantity: 1 });
    const at = (await alarmOf(stub))!;
    expect(Math.abs(at - (Date.now() + DRAFT_TTL_MS))).toBeLessThan(10_000);

    await stub.clearDraft();
    expect(await alarmOf(stub)).toBeNull();
  });

  it("leaves a draft touched today alone and sets the next alarm", async () => {
    const stub = userState(tenant("org-alarm", "fresh"));
    await stub.addItem({ product: "Hammer", quantity: 1 });
    await ageDraft(stub, 23 * HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.getDraft())?.items).toHaveLength(1);
    // About an hour left, so it comes back to look again then.
    const at = (await alarmOf(stub))!;
    expect(Math.abs(at - (Date.now() + HOUR))).toBeLessThan(10_000);
  });

  it("throws away a draft untouched for 24 hours, and then has nothing left to schedule", async () => {
    const stub = userState(tenant("org-alarm", "stale"));
    await stub.addItem({ customer: "Acme", product: "Hammer", quantity: 1 });
    await ageDraft(stub, 25 * HOUR);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getDraft()).toBeNull();
    expect(await alarmOf(stub)).toBeNull();
    // A new draft afterwards starts clean, with its own id.
    const next = await stub.addItem({ product: "Saw", quantity: 2 });
    expect(next.ok && next.draft.items).toEqual([{ product: "Saw", quantity: 2 }]);
  });

  it("also drops the marker of a submit that never reported back", async () => {
    const stub = userState(tenant("org-alarm", "stuck"));
    await stub.addItem({ customer: "Acme", product: "Hammer", quantity: 1 });
    expect((await stub.beginSubmit()).state).toBe("started");
    await ageDraft(stub, 25 * HOUR);
    await sqlOf(stub, (sql) => sql.exec("UPDATE submissions SET at = ?", Date.now() - 25 * HOUR));
    await runDurableObjectAlarm(stub);
    expect(await stub.getDraft()).toBeNull();
    expect(await sqlOf(stub, (sql) => sql.exec("SELECT count(*) AS n FROM submissions").one().n)).toBe(0);
  });

  it("doesn't pull a draft out from under a submit that started a moment ago", async () => {
    const stub = userState(tenant("org-alarm", "busy"));
    await stub.addItem({ customer: "Acme", product: "Hammer", quantity: 1 });
    await ageDraft(stub, 25 * HOUR);
    expect((await stub.beginSubmit()).state).toBe("started");
    await runDurableObjectAlarm(stub);
    expect(await stub.getDraft()).not.toBeNull();
    expect(await alarmOf(stub)).not.toBeNull();
  });

  it("forgets a finished submit after 7 days but keeps a recent one", async () => {
    const stub = userState(tenant("org-alarm", "records"));
    await sqlOf(stub, (sql) => {
      sql.exec("INSERT INTO submissions (draft_id, status, order_no, order_id, at) VALUES ('old', 'done', 'SO-1', '1', ?)", Date.now() - 8 * 24 * HOUR);
      sql.exec("INSERT INTO submissions (draft_id, status, order_no, order_id, at) VALUES ('new', 'done', 'SO-2', '2', ?)", Date.now() - 1 * HOUR);
    });
    await stub.addItem({ product: "Hammer", quantity: 1 }); // sets an alarm
    await runDurableObjectAlarm(stub);
    const left = await sqlOf(stub, (sql) => sql.exec<{ draft_id: string }>("SELECT draft_id FROM submissions").toArray());
    expect(left.map((r) => r.draft_id)).toEqual(["new"]);
  });
});
