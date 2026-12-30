import { type WorkflowInstanceIntrospector, type WorkflowIntrospector, introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { type Db } from "../src/db/client";
import { APPROVAL_EVENT, lastFullYear } from "../src/reports/schema";
import {
  buildSummary,
  countOrdersInRange,
  findReport,
  insertReport,
  loadMonth,
  loadYearMonth,
  rangeHasOrders,
  readReport,
} from "../src/reports/store";
import { asConnector, withOwnerDb } from "./db";
import { approvalLink, openPage, press } from "./approvals";
import { ADMIN_ONLY_TEXT, CAN_SHOW_FORMS, type ToolResult, callToolAs, orgIdOf, postRpcRaw } from "./helpers";
import { type SignedInUser, cookieOf, signInWithOAuth } from "./oauth";

// The year-end sales report: a durable Cloudflare Workflow started, checked and
// approved through the real tools. The Workflow runs in the Workers runtime
// against this run's own Neon branch. The Vitest plugin's introspector lets a
// test skip sleeps, mock a step, fail a step a number of times, force the
// approval wait to time out, and wait for a status, so the slow or awkward
// parts (minutes of sleeping, days of waiting) run in seconds.

const testEnv = env as unknown as Env;
const YEAR = 2025; // the demo company's sales are all in 2025

type Modifier = Parameters<Parameters<WorkflowIntrospector["modifyAll"]>[0]>[0];

const pad = (month: number) => String(month).padStart(2, "0");

type Totals = { orders: number; units: number; revenue: number };
type Summary = {
  year: number;
  totals: Totals;
  by_month: { month: string; orders: number; units: number; revenue: number }[];
  top_products: { name: string; revenue: number }[];
  top_customers: { name: string; revenue: number }[];
  note: string | null;
};
type Status = {
  report_id: string;
  state: string;
  step: string;
  finished: boolean;
  reason: string | null;
  published_at: string | null;
  summary: Summary | null;
};

const text = (result: ToolResult) => result.content[0]?.text ?? "";
const statusOf = async (user: SignedInUser, reportId?: string) => {
  const result = await callToolAs(user.accessToken, "get_report_status", reportId ? { report_id: reportId } : {});
  expect(result.isError, text(result)).toBeFalsy();
  return result.structuredContent as Status;
};

/** A user with their own company, holding the demo customers, products and 2025 orders. */
async function adminWithCompany(email: string): Promise<{ user: SignedInUser; orgId: string }> {
  const user = await signInWithOAuth(email);
  const orgId = await orgIdOf(user.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));
  return { user, orgId };
}

/**
 * A second user in an existing company, and in that company only (so their
 * token speaks for it), with the role given. Signing in again after the move
 * gets the token for that one company.
 */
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

const setRole = (userId: string, role: "admin" | "member") =>
  testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = ? WHERE "userId" = ?`).bind(role, userId).run();

/** Makes the twelve month steps return at once with no data, so a test about something else doesn't wait on them. */
const skipLoads = async (m: Modifier) => {
  for (let month = 1; month <= 12; month++) {
    await m.mockStepResult({ name: `load-${YEAR}-${pad(month)}` }, { orders: 0, units: 0, revenue: 0 });
  }
};

type Run = { reportId: string; instance: WorkflowInstanceIntrospector };

/**
 * Starts a report through the real tool with the introspector's changes
 * applied to the instance, runs `test`, and always disposes the introspector
 * so one test's mocks never reach the next.
 */
async function withRun<T>(
  starter: SignedInUser,
  mocks: (m: Modifier) => Promise<void>,
  test: (run: Run) => Promise<T>,
): Promise<T> {
  const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
  try {
    await introspector.modifyAll(async (m) => {
      // No waiting for sleeps, and no waiting between retries: the behaviour is the same, only faster.
      await m.disableSleeps();
      await m.disableRetryDelays();
      await mocks(m);
    });
    const started = await callToolAs(starter.accessToken, "start_sales_report", { year: YEAR });
    expect(started.isError, text(started)).toBeFalsy();
    const reportId = (started.structuredContent as { report_id: string }).report_id;
    const [instance] = await introspector.get();
    expect(instance, "the Workflow instance exists").toBeDefined();
    return await test({ reportId, instance: instance! });
  } finally {
    await introspector.dispose();
  }
}

/** Sends the approval event straight to a run, as approve_report does after its checks, so a test controls the timing. */
async function sendApproval(reportId: string, approverId: string): Promise<void> {
  const instance = await testEnv.SALES_REPORT.get(reportId);
  await instance.sendEvent({ type: APPROVAL_EVENT, payload: { approverId } });
}

type Snapshot = {
  status: string;
  reason: string | null;
  step: string;
  approvedBy: string | null;
  publishedAt: string | null;
  ledgerRows: number;
};

/** What a run wrote for a company, read as the connector under row-level security. */
const snapshot = (orgId: string, reportId: string): Promise<Snapshot> =>
  asConnector(orgId, async (db) => {
    const run = await db.query<{
      status: string;
      status_reason: string | null;
      current_step: string;
      approved_by: string | null;
      published_at: string | null;
    }>(
      `SELECT status, status_reason, current_step, approved_by, published_at::text AS published_at
       FROM public.sales_reports WHERE report_id = $1`,
      [reportId],
    );
    const lines = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.sales_report_lines WHERE report_id = $1`, [reportId]);
    const row = run.rows[0]!;
    return {
      status: row.status,
      reason: row.status_reason,
      step: row.current_step,
      approvedBy: row.approved_by,
      publishedAt: row.published_at,
      ledgerRows: lines.rows[0]!.n,
    };
  });

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("a report is built from real sales, approved by an admin and published", () => {
  let admin: SignedInUser;
  let approver: SignedInUser;
  let member: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("report-happy-admin@example.com"));
    approver = await joinAs("report-happy-approver@example.com", orgId, "admin");
    member = await joinAs("report-happy-member@example.com", orgId, "member");
  });

  it("retries a month that fails once, waits for approval, and publishes figures that match get_sales_summary", async () => {
    await withRun(
      admin,
      // July fails on its first try, then runs for real: the retry is what the Workflow is for.
      async (m) => m.mockStepError({ name: `load-${YEAR}-07` }, new Error("Neon timeout"), 1),
      async ({ reportId, instance }) => {
        // The run reaches the approval wait with the whole year added up.
        await instance.waitForStepResult({ name: "compute-report" });

        const built = await statusOf(admin, reportId);
        expect(built).toMatchObject({ state: "awaiting_approval", finished: false, published_at: null });
        const summary = built.summary!;
        expect(summary.by_month.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `${YEAR}-${pad(i + 1)}`));
        // The retried month holds real figures, so the second try did the work.
        expect(summary.by_month[6]!.orders).toBeGreaterThan(0);
        expect(summary.top_products.length).toBeGreaterThan(0);
        expect(summary.top_customers.length).toBeGreaterThan(0);
        expect(summary.note).toBeNull();

        // The same year through get_sales_summary: the report's totals are computed the same way.
        const direct = await callToolAs(admin.accessToken, "get_sales_summary", {
          group_by: "month",
          from: `${YEAR}-01-01`,
          to: `${YEAR}-12-31`,
          limit: 12,
        });
        const { totals } = direct.structuredContent as { totals: Totals };
        expect(summary.totals.orders).toBe(totals.orders);
        expect(summary.totals.units).toBe(totals.units);
        expect(summary.totals.revenue).toBeCloseTo(totals.revenue, 2);

        // A plain member of the company can read the report, but not approve it.
        expect(await statusOf(member, reportId)).toMatchObject({ state: "awaiting_approval" });
        const refused = await callToolAs(member.accessToken, "approve_report", { report_id: reportId });
        expect(refused.isError).toBe(true);
        expect(text(refused)).toBe(ADMIN_ONLY_TEXT);
        expect((await snapshot(orgId, reportId)).status).toBe("awaiting_approval");

        // An admin approves. The tool only sends the event: the Workflow publishes.
        const approved = await callToolAs(approver.accessToken, "approve_report", { report_id: reportId });
        expect(approved.isError, text(approved)).toBeFalsy();
        expect(approved.structuredContent).toEqual({ report_id: reportId, status: "approval_sent" });

        await instance.waitForStatus("complete");
        expect(await instance.getOutput()).toEqual({ outcome: "published" });

        const done = await statusOf(admin, reportId);
        expect(done).toMatchObject({ state: "published", finished: true, reason: null });
        expect(done.published_at).not.toBeNull();
        expect((await snapshot(orgId, reportId)).approvedBy).toBe(approver.userId);

        // Approving again changes nothing and says why.
        const again = await callToolAs(approver.accessToken, "approve_report", { report_id: reportId });
        expect(again.isError).toBe(true);
        expect(text(again)).toMatch(/already published/);
      },
    );
  }, 240_000);

  it("approve_report asks the person first, in a form or on the page, and the report's card follows it to published", async () => {
    await withRun(admin, skipLoads, async ({ reportId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });
      const args = { report_id: reportId };
      const approve = async (capabilities = {}, more = {}) =>
        (await postRpcRaw<ToolResult & { resultType?: string; requestState?: string; inputRequests?: { confirm: { params: { message: string } } } }>(
          "tools/call", { name: "approve_report", arguments: args, ...more }, "approve_report", approver.accessToken, capabilities,
        )).body.result!;

      // An app with forms: the form says which report, and a no leaves it waiting.
      const form = await approve(CAN_SHOW_FORMS);
      expect(form.resultType).toBe("input_required");
      expect(form.inputRequests!.confirm.params.message).toMatch(new RegExp(`sales report for ${YEAR}[^]*type PUBLISH`));
      expect((await approve(CAN_SHOW_FORMS, { requestState: form.requestState, inputResponses: { confirm: { action: "decline" } } })).isError).toBe(true);

      // An app without: the model calling again, on its own, publishes nothing.
      const link = approvalLink(text(await approve()));
      expect(link).not.toBeNull();
      expect((await approve()).isError).toBe(true);
      // What the report card reads while it waits (it calls get_report_status, never approve_report).
      expect(await statusOf(admin, reportId)).toMatchObject({ state: "awaiting_approval", task_status: "working", finished: false });
      expect(await (await openPage(link!, cookieOf(approver.accessToken))).text()).toContain(`sales report for ${YEAR}`);

      await press(link!, "approve", cookieOf(approver.accessToken));
      expect((await snapshot(orgId, reportId)).status).toBe("awaiting_approval");
      const sent = await approve();
      expect(sent.isError, text(sent)).toBeFalsy();
      await instance.waitForStatus("complete");
      expect(await statusOf(admin, reportId)).toMatchObject({ state: "published", task_status: "completed", finished: true });
    });
  }, 240_000);

  it("adding a month twice writes the same rows, so a retried step changes nothing", async () => {
    const reportId = crypto.randomUUID();
    await asConnector(orgId, async (db: Db) => {
      await insertReport(db, orgId, { reportId, createdBy: admin.userId, year: YEAR });
      const ledger = async () =>
        (
          await db.query(
            `SELECT month, kind, key, name, orders, units, revenue::float8 AS revenue
             FROM public.sales_report_lines WHERE report_id = $1 ORDER BY month, kind, key`,
            [reportId],
          )
        ).rows;

      const first = await loadMonth(db, orgId, reportId, YEAR, 3);
      const afterOne = await ledger();
      const second = await loadMonth(db, orgId, reportId, YEAR, 3);
      const afterTwo = await ledger();

      expect(first.orders).toBeGreaterThan(0);
      expect(second).toEqual(first);
      expect(afterTwo).toEqual(afterOne);
      // The month's own row, plus at least one product and one customer.
      expect(afterOne.filter((r) => r.kind === "month")).toHaveLength(1);
      expect(afterOne.some((r) => r.kind === "product")).toBe(true);
      expect(afterOne.some((r) => r.kind === "customer")).toBe(true);
    });
  });

  it("a report over several years keeps each year's months apart, and adds them up like a single year", async () => {
    const single = crypto.randomUUID();
    const several = crypto.randomUUID();
    await asConnector(orgId, async (db: Db) => {
      await insertReport(db, orgId, { reportId: single, createdBy: admin.userId, year: YEAR });
      await insertReport(db, orgId, { reportId: several, createdBy: admin.userId, year: YEAR - 1, endYear: YEAR });
      const read = await readReport(db, orgId, admin.userId, several);
      expect(read).toMatchObject({ year: YEAR - 1, endYear: YEAR });
      expect(await findReport(db, orgId, several)).toMatchObject({ year: YEAR - 1, endYear: YEAR });
      expect(await findReport(db, orgId, single)).toMatchObject({ year: YEAR, endYear: null });

      // The same month of two years doesn't collide, and a month with no orders is a zero row.
      const march = await loadMonth(db, orgId, single, YEAR, 3);
      const first = await loadYearMonth(db, orgId, several, YEAR, 3);
      const empty = await loadYearMonth(db, orgId, several, YEAR - 1, 3);
      expect(first).toEqual(march);
      expect(empty).toEqual({ orders: 0, units: 0, revenue: 0 });

      // Adding a month twice writes the same rows.
      const rows = async () =>
        (await db.query(`SELECT year, month, kind, key FROM public.sales_report_year_lines WHERE report_id = $1 ORDER BY year, month, kind, key`, [several])).rows;
      const afterOne = await rows();
      expect(await loadYearMonth(db, orgId, several, YEAR, 3)).toEqual(first);
      expect(await rows()).toEqual(afterOne);

      // The summary names both years, labels each month with its own year, and matches the single-year figures for the month.
      const summary = await buildSummary(db, orgId, several, YEAR - 1, null, YEAR);
      expect(summary).toMatchObject({ year: YEAR - 1, end_year: YEAR });
      expect(summary.by_month.map((m) => m.month)).toEqual([`${YEAR - 1}-03`, `${YEAR}-03`]);
      expect(summary.totals).toEqual(march);
      const oneYear = await buildSummary(db, orgId, single, YEAR, null);
      expect(oneYear).not.toHaveProperty("end_year");
      expect(oneYear.top_products).toEqual(summary.top_products);
    });
  });

  it("counts the orders a report would cover, as a range of years", async () => {
    await asConnector(orgId, async (db: Db) => {
      const all = await countOrdersInRange(db, orgId, YEAR, YEAR);
      expect(all).toBeGreaterThan(0);
      // 2024 has none, so adding it changes nothing; the range ends at the end of its last year.
      expect(await countOrdersInRange(db, orgId, YEAR - 1, YEAR)).toBe(all);
      expect(await countOrdersInRange(db, orgId, YEAR - 5, YEAR - 1)).toBe(0);
      expect(await rangeHasOrders(db, orgId, YEAR - 1, YEAR)).toBe(true);
      expect(await rangeHasOrders(db, orgId, YEAR - 5, YEAR - 1)).toBe(false);
    });
  });

  it("writes one log line per step with the company, user and request, and nothing from the data", async () => {
    const lines: string[] = [];
    const original = console.log;
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
      original(...args);
    });

    await withRun(
      admin,
      async (m) => {
        await skipLoads(m);
        await m.forceEventTimeout({ name: "wait-for-approval" });
      },
      async ({ reportId, instance }) => {
        await instance.waitForStatus("complete");
        const steps = lines.filter((l) => l.includes(`"event":"report_step"`)).map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(steps.map((s) => s.step)).toEqual(expect.arrayContaining(["check-imports-1", "compute-report", "record-expired"]));
        const common = ["actor", "durationMs", "event", "orgId", "outcome", "reportId", "requestId", "step"];
        for (const entry of steps) {
          // A step done for the person is logged as them. A step that acts for no one (recording that the run
          // ended) is logged as its own service identity, and the person is only `startedBy` (SECURITY.md R11).
          const service = entry.actor === "service:report-recorder";
          expect(Object.keys(entry).sort()).toEqual([...common, service ? "startedBy" : "userId"].sort());
          expect(entry).toMatchObject(
            service ? { orgId, reportId, startedBy: admin.userId } : { orgId, reportId, userId: admin.userId, actor: `user:${admin.userId}` },
          );
        }
        for (const entry of steps.filter((s) => String(s.step).startsWith("record-"))) {
          expect(entry.actor).toBe("service:report-recorder");
        }
        // No customer or product name from the sales data reaches a log line.
        expect(lines.filter((l) => l.includes(`"event":"report_step"`)).join("\n")).not.toMatch(/Traders|Drill|Tape/i);
      },
    );
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("the last full year", () => {
  it("is the year before the current one, in UTC", () => {
    expect(lastFullYear(new Date("2026-12-14T12:00:00Z"))).toBe(2025);
    expect(lastFullYear(new Date("2026-01-01T00:00:00Z"))).toBe(2025);
    expect(lastFullYear(new Date("2025-12-31T23:59:59Z"))).toBe(2024);
  });
});

describe("a report nobody approves", () => {
  it("expires with a reason, and can't be approved afterwards", async () => {
    const { user, orgId } = await adminWithCompany("report-expiry@example.com");
    await withRun(
      user,
      async (m) => {
        await skipLoads(m);
        await m.forceEventTimeout({ name: "wait-for-approval" });
      },
      async ({ reportId, instance }) => {
        await instance.waitForStatus("complete");
        expect(await instance.getOutput()).toEqual({ outcome: "expired" });

        expect(await statusOf(user, reportId)).toMatchObject({ state: "expired", finished: true });
        const after = await snapshot(orgId, reportId);
        expect(after).toMatchObject({ status: "expired", publishedAt: null });
        expect(after.reason).toMatch(/Nobody approved the report/);

        const approve = await callToolAs(user.accessToken, "approve_report", { report_id: reportId });
        expect(approve.isError).toBe(true);
        expect(text(approve)).toMatch(/expired because nobody approved it in time/);
      },
    );
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("authority is checked again when the report is published (checklist: authority at run time)", () => {
  it("doesn't publish when the approver was demoted after approving", async () => {
    const { user: admin, orgId } = await adminWithCompany("report-demote-admin@example.com");
    const approver = await joinAs("report-demote-approver@example.com", orgId, "admin");

    await withRun(admin, skipLoads, async ({ reportId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });

      // The approver's approval is on its way, and then they lose admin before the publish step reads their role.
      await setRole(approver.userId, "member");
      await sendApproval(reportId, approver.userId);

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });

      const after = await snapshot(orgId, reportId);
      expect(after).toMatchObject({ status: "refused", publishedAt: null, approvedBy: null });
      expect(after.reason).toMatch(/no longer an admin of the company/);
      expect(await statusOf(admin, reportId)).toMatchObject({ state: "refused", finished: true });
    });
  }, 240_000);

  it("doesn't publish when the user who started the report was removed from the company", async () => {
    const { user: starter, orgId } = await adminWithCompany("report-removed-starter@example.com");
    const approver = await joinAs("report-removed-approver@example.com", orgId, "admin");

    await withRun(starter, skipLoads, async ({ reportId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });

      await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(starter.userId).run();
      // A different, still-valid admin approves: the starter's removal alone must stop the publish.
      const approved = await callToolAs(approver.accessToken, "approve_report", { report_id: reportId });
      expect(approved.isError, text(approved)).toBeFalsy();

      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });
      const after = await snapshot(orgId, reportId);
      expect(after).toMatchObject({ status: "refused", publishedAt: null });
      expect(after.reason).toMatch(/no longer a member of the company/);
    });
  }, 240_000);

  it("stops a run whose starter was removed before it began, and builds nothing", async () => {
    const { user: starter, orgId } = await adminWithCompany("report-gone-before@example.com");
    const reportId = crypto.randomUUID();
    // The run is recorded, then the user is removed, then the Workflow starts: its first step must stop.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await insertReport(db, orgId, { reportId, createdBy: starter.userId, year: YEAR });
      await db.query("COMMIT");
    });
    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(starter.userId).run();

    const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableSleeps();
        await m.disableRetryDelays();
      });
      await testEnv.SALES_REPORT.create({
        id: reportId,
        params: { tenant: { orgId, userId: starter.userId, requestId: crypto.randomUUID() }, year: YEAR },
      });
      const [instance] = await introspector.get();
      await instance!.waitForStatus("complete");
      // A stop on purpose ends as a normal outcome, with the reason recorded, and not a single month was read.
      expect(await instance!.getOutput()).toEqual({ outcome: "refused" });
      const after = await snapshot(orgId, reportId);
      expect(after).toMatchObject({ status: "refused", ledgerRows: 0 });
      expect(after.reason).toMatch(/no longer a member of the company/);
    } finally {
      await introspector.dispose();
    }
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("a step that keeps failing", () => {
  it("ends the run as failed with a plain reason, never the raw error", async () => {
    const { user, orgId } = await adminWithCompany("report-failing@example.com");
    await withRun(
      user,
      async (m) => {
        await m.mockStepResult({ name: "check-imports-1" }, { pending: 0 });
        // March fails on every attempt, with a message that quotes "data".
        await m.mockStepError({ name: `load-${YEAR}-03` }, new Error("ZZ-SECRET-ROW-DATA: duplicate key"));
      },
      async ({ reportId, instance }) => {
        await instance.waitForStatus("errored");

        const after = await snapshot(orgId, reportId);
        expect(after.status).toBe("failed");
        // Says where it stopped in plain words (March of the report's year), not by the internal step name.
        expect(after.reason).toContain(`March ${YEAR}`);
        expect(after.reason).not.toContain(`load-${YEAR}-03`);
        expect(after.reason).not.toContain("ZZ-SECRET");
        expect(after.publishedAt).toBeNull();

        const status = await statusOf(user, reportId);
        expect(status).toMatchObject({ state: "failed", finished: true });
        expect(JSON.stringify(status)).not.toContain("ZZ-SECRET");
        expect(status.reason).toMatch(/Start a new report/);
      },
    );
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("step 12 imports that are still running", () => {
  it("are waited for with step.sleep, and the report says so if they never finish", async () => {
    const { user, orgId } = await adminWithCompany("report-imports@example.com");
    // An import with rows still waiting in the queue, planted the way bulk_import_orders records one.
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
      await db.query(`INSERT INTO public.imports (org_id, import_id, created_by, total_rows) VALUES ($1, $2, $3, 5)`, [
        orgId,
        crypto.randomUUID(),
        user.userId,
      ]);
      await db.query("COMMIT");
    });

    await withRun(user, skipLoads, async ({ reportId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });
      // Five checks, a sleep between each, then the report is built anyway, with a note.
      expect(await instance.waitForStepResult({ name: "check-imports-5" })).toEqual({ pending: 1 });
      const built = await statusOf(user, reportId);
      expect(built.summary?.note).toMatch(/1 order import was still running/);
    });
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("start_sales_report", () => {
  let admin: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("report-start@example.com"));
  });

  const reportCount = () =>
    asConnector(orgId, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.sales_reports`)).rows[0]!.n);

  it("starts nothing for a year with no orders, and says what to do", async () => {
    const before = await reportCount();
    const result = await callToolAs(admin.accessToken, "start_sales_report", { year: 2019 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/no orders in 2019/);
    expect(await reportCount()).toBe(before);
  });

  it("refuses a year outside the range, with what to send instead", async () => {
    const result = await callToolAs(admin.accessToken, "start_sales_report", { year: 1850 });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/2000 or later/);
  });

  it("marks the run failed, rather than running for ever, when the Workflow can't be created", async () => {
    vi.spyOn(testEnv.SALES_REPORT, "create").mockRejectedValue(new Error("Workflows is down"));
    const before = await reportCount();
    const result = await callToolAs(admin.accessToken, "start_sales_report", { year: YEAR });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/couldn't be started/);
    expect(await reportCount()).toBe(before + 1);

    vi.restoreAllMocks();
    expect(await statusOf(admin)).toMatchObject({ state: "failed", finished: true, reason: "The report could not be started. Start it again." });
  });

  it("covers the last full calendar year when no year is given, and hands that year to the Workflow", async () => {
    // Nothing real starts: create is replaced, so the test sees the params the Workflow would get.
    const create = vi.spyOn(testEnv.SALES_REPORT, "create").mockResolvedValue({} as never);
    const expected = lastFullYear(new Date());
    const result = await callToolAs(admin.accessToken, "start_sales_report", {});
    // The demo company's orders are all in 2025. While that is the last full year the report starts with it;
    // in a later year the company has no orders then, and the answer names the year it chose. Either way
    // the default was applied, so a clock change can't make this test pass by accident.
    const params = create.mock.calls[0]?.[0]?.params as { year?: number } | undefined;
    const used = params?.year ?? Number(/no orders in (\d{4})/.exec(text(result))?.[1]);
    expect(used).toBe(expected);
  });

  it("says so when there is no report to check", async () => {
    const { user } = await adminWithCompany("report-none@example.com");
    const result = await callToolAs(user.accessToken, "get_report_status", {});
    expect(result.isError, text(result)).toBeFalsy();
    expect(text(result)).toMatch(/haven't started a report yet/);
    expect(result.structuredContent).toMatchObject({ state: "none", finished: true, report_id: null });
  });
});

// ---------------------------------------------------------------------------

describe("another company can't reach a report (checklist: tenant isolation)", () => {
  let a: SignedInUser;
  let aOrg: string;
  let b: SignedInUser;
  let bOrg: string;

  beforeAll(async () => {
    ({ user: a, orgId: aOrg } = await adminWithCompany("report-iso-a@example.com"));
    // Company B has no sales of its own: anything it sees would be A's.
    b = await signInWithOAuth("report-iso-b@example.com");
    bOrg = await orgIdOf(b.userId);
  });

  it("answers B's status and approval calls on A's report exactly as it answers a made-up ID, and A's run stays waiting", async () => {
    await withRun(a, skipLoads, async ({ reportId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });
      // Positive control: A sees and could approve its own report.
      expect(await statusOf(a, reportId)).toMatchObject({ state: "awaiting_approval" });

      const unknown = crypto.randomUUID();
      const sameAnswer = (real: ToolResult, fake: ToolResult) =>
        expect(text(real).replaceAll(reportId, "<id>")).toBe(text(fake).replaceAll(unknown, "<id>"));

      for (const tool of ["get_report_status", "approve_report"]) {
        const real = await callToolAs(b.accessToken, tool, { report_id: reportId });
        const fake = await callToolAs(b.accessToken, tool, { report_id: unknown });
        expect(real.isError, tool).toBe(true);
        expect(real.structuredContent, tool).toBeUndefined();
        sameAnswer(real, fake);
        expect(text(real), tool).toMatch(/couldn't find that report in your company/);
      }

      // B's "latest report" is B's own, and B has none.
      expect(text(await callToolAs(b.accessToken, "get_report_status", {}))).toMatch(/haven't started a report yet/);

      // The refused approval never reached A's run: its instance hasn't finished (it is still waiting for
      // an approval), and the report is unapproved and unpublished.
      const live = await (await testEnv.SALES_REPORT.get(reportId)).status();
      expect(["running", "waiting"]).toContain(live.status);
      expect(await snapshot(aOrg, reportId)).toMatchObject({ status: "awaiting_approval", approvedBy: null, publishedAt: null });
    });
  }, 240_000);

  it("gives B no orders to report on, so B can't start a report from A's sales", async () => {
    const result = await callToolAs(b.accessToken, "start_sales_report", { year: YEAR });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/no orders in 2025/);
  });

  it("is enforced by the queries themselves, not only by row-level security", async () => {
    const reportId = crypto.randomUUID();
    await withOwnerDb(async (db) => {
      await db.query("BEGIN");
      await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [aOrg]);
      await insertReport(db, aOrg, { reportId, createdBy: a.userId, year: YEAR });
      await db.query("COMMIT");
    });

    // As the owner, which bypasses row-level security and has no company set, asking as B.
    await withOwnerDb(async (db) => {
      expect(await findReport(db, bOrg, reportId)).toBeNull();
      expect(await readReport(db, bOrg, b.userId, reportId)).toBeNull();
      expect(await readReport(db, bOrg, b.userId, null)).toBeNull();
      // Positive control: the same calls as A find it, so the nulls above aren't because nothing works.
      expect(await findReport(db, aOrg, reportId)).toMatchObject({ createdBy: a.userId, year: YEAR });
      expect(await readReport(db, aOrg, a.userId, reportId)).toMatchObject({ reportId });
    });
  });
});
