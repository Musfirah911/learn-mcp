import { type WorkflowInstanceIntrospector, type WorkflowIntrospector, introspectWorkflow, introspectWorkflowInstance } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import {
  CANCELLED_BY_ADMIN,
  CANCELLED_BY_STARTER,
  CONFIRM_CHUNKS,
  CONFIRM_EVENT,
  CONFIRM_STEP,
  DECLINED,
  NOBODY_CONFIRMED,
  WRONG_ANSWERER,
} from "../src/reports/schema";
import { insertReport } from "../src/reports/store";
import { TASKS_EXTENSION, TASKS_NOT_DECLARED, TASK_NOT_FOUND, confirmationKey } from "../src/reports/tasks";
import { asConnector, withOwnerDb } from "./db";
import { type RpcError, type ToolResult, callToolAs, orgIdOf, postRpc, postRpcRaw } from "./helpers";
import { approvalLink } from "./approvals";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// generate_sales_report as an MCP task (Tasks extension, spec 2026-07-28):
// the task handle it returns, and what tasks/get says at each point of the
// step 13 Workflow's run. The Workflow runs for real against this run's own
// Neon branch; the Vitest plugin's introspector skips sleeps and the months
// a test isn't about.

const testEnv = env as unknown as Env;
const YEAR = 2025; // the demo company's sales are all in 2025
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };

type Modifier = Parameters<Parameters<WorkflowIntrospector["modifyAll"]>[0]>[0];
type Task = {
  resultType?: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  result?: ToolResult;
  error?: RpcError;
};

const pad = (month: number) => String(month).padStart(2, "0");
const text = (result: ToolResult) => result.content[0]?.text ?? "";

/** Calls generate_sales_report, declaring the Tasks extension or not, and returns the raw result. */
async function generate(user: SignedInUser, withTasks: boolean, args: Record<string, unknown> = { from_year: YEAR }) {
  const { status, body } = await postRpc<ToolResult & Partial<Task>>(
    "tools/call",
    { name: "generate_sales_report", arguments: args },
    "generate_sales_report",
    user.accessToken,
    withTasks ? TASKS : {},
  );
  expect(status, JSON.stringify(body)).toBe(200);
  expect(body.result, JSON.stringify(body)).toBeDefined();
  return body.result!;
}

/** tasks/get as a user, declaring the Tasks extension unless told not to. */
const getTask = (user: SignedInUser, taskId: string, withTasks = true) =>
  postRpc<Task>("tasks/get", { taskId }, taskId, user.accessToken, withTasks ? TASKS : {});

async function taskOf(user: SignedInUser, taskId: string): Promise<Task> {
  const { body } = await getTask(user, taskId);
  expect(body.error, JSON.stringify(body.error)).toBeUndefined();
  return body.result!;
}

/** Polls tasks/get until the task has the status (a Workflow's status takes a moment to follow its steps). */
async function waitForTask(user: SignedInUser, taskId: string, status: string): Promise<Task> {
  let last: Task | undefined;
  for (let attempt = 0; attempt < 80; attempt++) {
    last = await taskOf(user, taskId);
    if (last.status === status) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`The task never became ${status}. Last answer: ${JSON.stringify(last)}`);
}

/** tasks/update with one answer to the report's question (the one it asked, unless a key is given). */
const answerTask = (user: SignedInUser, taskId: string, answer: unknown, key = confirmationKey(taskId)) =>
  postRpc<Record<string, unknown>>("tasks/update", { taskId, inputResponses: { [key]: answer } }, taskId, user.accessToken, TASKS);

const YES = { action: "accept", content: { confirm: true } };

const cancelTask = (user: SignedInUser, taskId: string) =>
  postRpc<Record<string, unknown>>("tasks/cancel", { taskId }, taskId, user.accessToken, TASKS);

/** The run's row, read as the connector under row-level security. */
const rowOf = (orgId: string, reportId: string) =>
  asConnector(orgId, async (db) => {
    const { rows } = await db.query<{ status: string; reason: string | null; step: string; ledger: number }>(
      `SELECT status, status_reason AS reason, current_step AS step,
              (SELECT count(*)::int FROM public.sales_report_year_lines l WHERE l.report_id = r.report_id) AS ledger
       FROM public.sales_reports r WHERE report_id = $1`,
      [reportId],
    );
    return rows[0]!;
  });

const removeFromCompany = (userId: string, orgId: string) =>
  testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`).bind(userId, orgId).run();

/** No status code, step name or raw error may reach a person. */
const plain = (words: string | undefined) => expect(words ?? "").not.toMatch(/load-\d{4}-\d{2}|check-member|wait-for-confirmation|refused|awaiting_approval|errored|terminated|Error:/);

async function adminWithCompany(email: string): Promise<{ user: SignedInUser; orgId: string }> {
  const user = await signInWithOAuth(email);
  const orgId = await orgIdOf(user.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));
  return { user, orgId };
}

/** A second user moved into an existing company, and that company only, with the role given. */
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

const skipLoadsFor = (years: number[]) => async (m: Modifier) => {
  for (const year of years) {
    for (let month = 1; month <= 12; month++) {
      await m.mockStepResult({ name: `load-${year}-${pad(month)}` }, { orders: 0, units: 0, revenue: 0 });
    }
  }
};
const skipLoads = skipLoadsFor([YEAR]);

/** A report over 2024 to 2025: the demo company has orders in 2025 only, which is enough to start one. */
const TWO_YEARS = { from_year: 2024, to_year: 2025 };
const skipTwoYears = skipLoadsFor([2024, 2025]);

/** Starts a task through the real tool with the introspector's changes applied, and always disposes the introspector. */
async function withTask<T>(
  starter: SignedInUser,
  mocks: (m: Modifier) => Promise<void>,
  test: (run: { taskId: string; handle: ToolResult & Partial<Task>; instance: WorkflowInstanceIntrospector }) => Promise<T>,
  args: Record<string, unknown> = { from_year: YEAR },
): Promise<T> {
  const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
  try {
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await mocks(m);
    });
    const handle = await generate(starter, true, args);
    expect(handle.isError, text(handle)).toBeFalsy();
    const [instance] = await introspector.get();
    expect(instance, "the Workflow instance exists").toBeDefined();
    return await test({ taskId: handle.taskId!, handle, instance: instance! });
  } finally {
    await introspector.dispose();
  }
}

// ---------------------------------------------------------------------------

describe("generate_sales_report", () => {
  let admin: SignedInUser;

  beforeAll(async () => {
    ({ user: admin } = await adminWithCompany("task-plain@example.com"));
  });

  it("gives a client without Tasks support the step 13 answer: a report_id for get_report_status", async () => {
    const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableSleeps();
        await skipLoads(m);
      });
      const result = await generate(admin, false);
      expect(result.isError, text(result)).toBeFalsy();
      expect(result.resultType).not.toBe("task");
      expect(result.taskId).toBeUndefined();
      const { report_id } = result.structuredContent as { report_id: string };

      const status = await callToolAs(admin.accessToken, "get_report_status", { report_id });
      expect(status.isError, text(status)).toBeFalsy();
      expect(status.structuredContent).toMatchObject({ report_id, year: YEAR });
    } finally {
      await introspector.dispose();
    }
  }, 240_000);

  it("starts nothing for a year with no orders, with or without Tasks", async () => {
    const { body } = await postRpc<ToolResult>(
      "tools/call",
      { name: "generate_sales_report", arguments: { from_year: 2019 } },
      "generate_sales_report",
      admin.accessToken,
      TASKS,
    );
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content[0]?.text).toMatch(/no orders in 2019/);
  });
});

describe("a report followed as a task", () => {
  let admin: SignedInUser;
  let starter: SignedInUser;
  let colleague: SignedInUser;
  let outsider: SignedInUser;

  beforeAll(async () => {
    let orgId: string;
    ({ user: admin, orgId } = await adminWithCompany("task-admin@example.com"));
    starter = await joinAs("task-starter@example.com", orgId, "member");
    colleague = await joinAs("task-colleague@example.com", orgId, "member");
    // Company B: its own company, no sales.
    outsider = await signInWithOAuth("task-outsider@example.com");
  });

  it("returns a handle at once, reports progress, and completes with the published figures", async () => {
    await withTask(starter, skipLoads, async ({ taskId, handle, instance }) => {
      // The handle: a task, the report's ID as the task's ID, no expiry, and a poll interval.
      expect(handle).toMatchObject({ resultType: "task", taskId, status: "working", ttlMs: null, pollIntervalMs: 5000 });
      expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
      expect((handle.structuredContent as { report_id: string }).report_id).toBe(taskId);

      // tasks/get works for the ID straight away (the spec requires it before a handle is handed out).
      const first = await taskOf(starter, taskId);
      expect(first.taskId).toBe(taskId);
      expect(["working", "completed"]).toContain(first.status);

      // Built: still working, waiting for an admin, and asked about less often.
      await instance.waitForStepResult({ name: "compute-report" });
      const waiting = await taskOf(starter, taskId);
      expect(waiting).toMatchObject({ status: "working", pollIntervalMs: 60_000 });
      expect(waiting.statusMessage).toMatch(/waiting for a company admin to approve it/);

      // Who may see it: the starter and the company's admin. A colleague who didn't start it, and another
      // company, get exactly the answer a made-up ID gets.
      expect((await taskOf(admin, taskId)).status).toBe("working");
      const unknown = await getTask(starter, crypto.randomUUID());
      const garbage = await getTask(starter, "not-a-task-id");
      for (const refused of [await getTask(colleague, taskId), await getTask(outsider, taskId), unknown, garbage]) {
        expect(refused.body.result).toBeUndefined();
        expect(refused.body.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      }

      // An admin approves (the step 13 tool); the task completes with the report as its result.
      const approved = await callToolAs(admin.accessToken, "approve_report", { report_id: taskId });
      expect(approved.isError, text(approved)).toBeFalsy();
      await instance.waitForStatus("complete");

      const done = await taskOf(starter, taskId);
      expect(done.status).toBe("completed");
      const status = await callToolAs(starter.accessToken, "get_report_status", { report_id: taskId });
      expect(done.result?.structuredContent).toMatchObject({
        report_id: taskId,
        year: YEAR,
        summary: (status.structuredContent as { summary: unknown }).summary,
      });
      expect(text(done.result!)).toMatch(/was published/);
    });
  }, 240_000);

  it("is failed, with a plain reason and never the raw error, when the Workflow errored", async () => {
    const { user } = await adminWithCompany("task-failed@example.com");
    await withTask(
      user,
      async (m) => {
        await m.mockStepResult({ name: "check-imports-1" }, { pending: 0 });
        await m.mockStepError({ name: `load-${YEAR}-03` }, new Error("ZZ-SECRET-ROW-DATA: duplicate key"));
      },
      async ({ taskId, instance }) => {
        await instance.waitForStatus("errored");
        const task = await taskOf(user, taskId);
        expect(task.status).toBe("failed");
        expect(task.statusMessage).toContain(`March ${YEAR}`);
        expect(task.error).toMatchObject({ code: -32603, message: task.statusMessage });
        expect(JSON.stringify(task)).not.toMatch(/ZZ-SECRET|load-2025-03/);
      },
    );
  }, 240_000);

  it("refuses tasks/get from a client that didn't declare Tasks support", async () => {
    const { body } = await getTask(admin, crypto.randomUUID(), false);
    expect(body.error).toMatchObject({ code: -32021, message: TASKS_NOT_DECLARED });
  });
});

// ---------------------------------------------------------------------------

describe("a report over several years asks before it builds", () => {
  let admin: SignedInUser;
  let starter: SignedInUser;
  let colleague: SignedInUser;
  let outsider: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("ask-admin@example.com"));
    starter = await joinAs("ask-starter@example.com", orgId, "member");
    colleague = await joinAs("ask-colleague@example.com", orgId, "member");
    outsider = await signInWithOAuth("ask-outsider@example.com");
  });

  it("moves to input_required with one form stating the size, builds nothing until the starter says yes, then completes", async () => {
    await withTask(starter, skipTwoYears, async ({ taskId, handle, instance }) => {
      expect(handle).toMatchObject({ resultType: "task", taskId, status: "working" });
      expect(handle.statusMessage).toMatch(/you will be asked to confirm/);

      // The run counts the orders, then waits. The task now asks.
      const counted = (await instance.waitForStepResult({ name: "count-orders" })) as { orders: number };
      expect(counted.orders).toBeGreaterThan(0);
      const asking = await waitForTask(starter, taskId, "input_required");
      plain(asking.statusMessage);
      const requests = (asking as unknown as { inputRequests: Record<string, { method: string; params: { mode: string; message: string; requestedSchema: unknown } }> }).inputRequests;
      expect(Object.keys(requests)).toEqual([confirmationKey(taskId)]);
      const question = requests[confirmationKey(taskId)]!;
      expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
      expect(question.params.message).toContain("2024 to 2025");
      expect(question.params.message).toContain(new Intl.NumberFormat("en-US").format(counted.orders));
      expect(question.params.requestedSchema).toMatchObject({ required: ["confirm"] });
      plain(question.params.message);

      // Nothing is built while it asks: the row is parked at the question and no month was gathered.
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP, ledger: 0 });

      // A client without Tasks reads the same state through get_report_status, in plain words.
      const status = await callToolAs(starter.accessToken, "get_report_status", { report_id: taskId });
      expect(status.structuredContent).toMatchObject({ state: "running", finished: false, year: 2024, end_year: 2025 });
      expect(text(status)).toMatch(/waiting for the person who started it to confirm/);
      plain(text(status));

      // Nobody else can answer: not a colleague, not another company, not even the company's admin.
      for (const other of [colleague, outsider, admin]) {
        const refused = await answerTask(other, taskId, YES);
        expect(refused.body.result).toBeUndefined();
        expect(refused.body.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      }
      // An answer to a question that was never asked, or one that can't be read, changes nothing.
      expect((await answerTask(starter, taskId, YES, "confirm-someone-elses")).body.error).toBeUndefined();
      expect((await answerTask(starter, taskId, { action: "accept", content: { confirm: "maybe" } })).body.error).toBeUndefined();
      expect((await answerTask(starter, taskId, { action: "accept" })).body.error).toBeUndefined();
      expect((await taskOf(starter, taskId)).status).toBe("input_required");

      // The starter says yes: the run checks the answer, then builds, then waits for an admin.
      const answered = await answerTask(starter, taskId, YES);
      expect(answered.body.error, JSON.stringify(answered.body.error)).toBeUndefined();
      expect(answered.body.result).toBeDefined();
      await instance.waitForStepResult({ name: "compute-report" });
      expect(await taskOf(starter, taskId)).toMatchObject({ status: "working", pollIntervalMs: 60_000 });

      // An answer after the question is closed is acknowledged and ignored.
      expect((await answerTask(starter, taskId, YES)).body.error).toBeUndefined();

      const built = await callToolAs(starter.accessToken, "get_report_status", { report_id: taskId });
      expect(built.structuredContent).toMatchObject({ state: "awaiting_approval", year: 2024, end_year: 2025 });
      expect(text(built)).toContain("2024 to 2025");

      const approved = await callToolAs(admin.accessToken, "approve_report", { report_id: taskId });
      expect(approved.isError, text(approved)).toBeFalsy();
      await instance.waitForStatus("complete");

      const done = await taskOf(starter, taskId);
      expect(done.status).toBe("completed");
      expect(done.result?.structuredContent).toMatchObject({ report_id: taskId, year: 2024, end_year: 2025 });
      expect(text(done.result!)).toContain("2024 to 2025");
      expect((await rowOf(orgId, taskId)).status).toBe("published");

      // Cancelling a finished task is acknowledged, and changes nothing.
      expect((await cancelTask(starter, taskId)).body.error).toBeUndefined();
      expect((await taskOf(starter, taskId)).status).toBe("completed");
    }, TWO_YEARS);
  }, 240_000);

  it.each([
    ["no", { action: "accept", content: { confirm: false } }],
    ["decline", { action: "decline" }],
    ["close", { action: "cancel" }],
  ])("is cancelled, with nothing built, when the starter answers %s", async (_name, answer) => {
    await withTask(starter, skipTwoYears, async ({ taskId, instance }) => {
      await waitForTask(starter, taskId, "input_required");
      const sent = await answerTask(starter, taskId, answer);
      expect(sent.body.error, JSON.stringify(sent.body.error)).toBeUndefined();
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });

      const task = await taskOf(starter, taskId);
      expect(task).toMatchObject({ status: "cancelled", statusMessage: DECLINED });
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "refused", reason: DECLINED, ledger: 0 });
      // A client without Tasks sees the same reason.
      const status = await callToolAs(starter.accessToken, "get_report_status", { report_id: taskId });
      expect(status.structuredContent).toMatchObject({ finished: true, reason: DECLINED });
      expect(text(status)).toContain(DECLINED);
    }, TWO_YEARS);
  }, 240_000);

  it("is cancelled by tasks/cancel while it asks: the row, the Workflow and the task all say so, with a plain reason", async () => {
    await withTask(starter, skipTwoYears, async ({ taskId }) => {
      await waitForTask(starter, taskId, "input_required");

      // Not a colleague, not another company: the same reply as a made-up ID, and the run goes on asking.
      for (const other of [colleague, outsider]) {
        const refused = await cancelTask(other, taskId);
        expect(refused.body.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
      }
      expect((await taskOf(starter, taskId)).status).toBe("input_required");

      const cancelled = await cancelTask(starter, taskId);
      expect(cancelled.body.error, JSON.stringify(cancelled.body.error)).toBeUndefined();
      expect(cancelled.body.result).toBeDefined();

      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "refused", reason: CANCELLED_BY_STARTER });
      const task = await taskOf(starter, taskId);
      expect(task).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_STARTER });
      plain(task.statusMessage);

      // Cancelling again is acknowledged, and the first reason stays.
      expect((await cancelTask(starter, taskId)).body.error).toBeUndefined();
      expect((await taskOf(starter, taskId)).statusMessage).toBe(CANCELLED_BY_STARTER);
      // An answer to a cancelled task is acknowledged and ignored.
      expect((await answerTask(starter, taskId, YES)).body.error).toBeUndefined();
      expect((await taskOf(starter, taskId)).status).toBe("cancelled");

      // The tools a client without Tasks uses say the same.
      const status = await callToolAs(starter.accessToken, "get_report_status", { report_id: taskId });
      expect(status.structuredContent).toMatchObject({ finished: true, reason: CANCELLED_BY_STARTER });
      expect(text(status)).toContain(CANCELLED_BY_STARTER);
      plain(text(status));
      const approve = await callToolAs(admin.accessToken, "approve_report", { report_id: taskId });
      expect(approve.isError).toBe(true);
      plain(text(approve));
    }, TWO_YEARS);
  }, 240_000);

  it("lets a company admin cancel a colleague's report, with the admin's reason, but not answer for them", async () => {
    await withTask(starter, skipLoads, async ({ taskId, instance }) => {
      // A single year builds at once and waits for approval: cancel it there.
      await instance.waitForStepResult({ name: "compute-report" });
      expect((await taskOf(admin, taskId)).status).toBe("working");
      expect((await cancelTask(admin, taskId)).body.error).toBeUndefined();

      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
      expect(await taskOf(admin, taskId)).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_ADMIN });
      expect(await taskOf(starter, taskId)).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_ADMIN });
      expect((await answerTask(admin, taskId, YES)).body.error).toMatchObject({ code: -32602, message: TASK_NOT_FOUND });
    });
  }, 240_000);

  it("is cancelled when nobody answers for a whole day", async () => {
    const { reportId, instance, done } = await startDirect(starter, orgId, async (m) => {
      await m.mockStepResult({ name: "count-orders" }, { orders: 3 });
      for (let chunk = 1; chunk <= CONFIRM_CHUNKS; chunk++) {
        await m.forceEventTimeout({ name: `wait-for-confirmation-${chunk}` });
        await m.mockStepResult({ name: `check-member-${chunk}` }, { member: true });
      }
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "expired" });
      expect(await taskOf(admin, reportId)).toMatchObject({ status: "cancelled", statusMessage: NOBODY_CONFIRMED });
      expect(await rowOf(orgId, reportId)).toMatchObject({ status: "expired", reason: NOBODY_CONFIRMED });
    } finally {
      await done();
    }
  }, 240_000);
});

// ---------------------------------------------------------------------------

/**
 * Starts a report over 2024 to 2025 directly, not through the tool, so a test
 * controls what happens before the run's first step (for example, the starter
 * having already been removed). The run is recorded in Neon first, as the tool
 * does, and `mocks` are applied to this one instance.
 */
async function startDirect(starter: SignedInUser, orgId: string, mocks: (m: Modifier) => Promise<void>) {
  const reportId = crypto.randomUUID();
  const instance = await introspectWorkflowInstance(testEnv.SALES_REPORT as Workflow, reportId);
  await instance.modify(async (m) => {
    await m.disableSleeps();
    await m.disableRetryDelays();
    await mocks(m);
  });
  await withOwnerDb(async (db) => {
    await db.query("BEGIN");
    await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
    await insertReport(db, orgId, { reportId, createdBy: starter.userId, year: 2024, endYear: 2025 });
    await db.query("COMMIT");
  });
  await testEnv.SALES_REPORT.create({
    id: reportId,
    params: { tenant: { orgId, userId: starter.userId, requestId: crypto.randomUUID() }, year: 2024, endYear: 2025 },
  });
  return { reportId, instance, done: () => instance.dispose() };
}

describe("a report waiting for an answer checks who is still allowed (checklist: authority at run time)", () => {
  let admin: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("authority-admin@example.com"));
  });

  const REMOVED = /no longer a member of the company.*Nothing was built\./;

  it("is cancelled at the next 15-minute check when the starter was removed while it waited", async () => {
    const starter = await joinAs("authority-removed-check@example.com", orgId, "member");
    await removeFromCompany(starter.userId, orgId);
    // The count step is skipped, so the first membership check is the one after the first wait.
    const { reportId, instance, done } = await startDirect(starter, orgId, async (m) => {
      await m.mockStepResult({ name: "count-orders" }, { orders: 3 });
      await m.forceEventTimeout({ name: "wait-for-confirmation-1" });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });
      const row = await rowOf(orgId, reportId);
      expect(row).toMatchObject({ status: "refused", step: "check-member-1", ledger: 0 });
      expect(row.reason).toMatch(REMOVED);
      // The admin, still a member, sees the task cancelled with that reason.
      const task = await taskOf(admin, reportId);
      expect(task).toMatchObject({ status: "cancelled", statusMessage: row.reason });
      plain(task.statusMessage);
    } finally {
      await done();
    }
  }, 240_000);

  // The submission checklist's own case: the task is seen in input_required, and only then is the starter removed.
  it("is cancelled, not continued, when the starter is removed while the task waits in input_required", async () => {
    const starter = await joinAs("authority-removed-waiting@example.com", orgId, "member");
    // No forced timeout and no mocked answer: the run really sits at its question.
    await withTask(starter, skipTwoYears, async ({ taskId, instance }) => {
      await waitForTask(starter, taskId, "input_required");
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP, ledger: 0 });

      await removeFromCompany(starter.userId, orgId);

      // The removed person can no longer answer through the task, and nothing has noticed yet: the run still asks.
      expect((await answerTask(starter, taskId, YES)).body.result).toBeUndefined();
      expect((await taskOf(admin, taskId)).status).toBe("input_required");
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP, ledger: 0 });

      // The answer that was already on its way arrives, and says yes. The run checks membership now and stops.
      await (await testEnv.SALES_REPORT.get(taskId)).sendEvent({
        type: CONFIRM_EVENT,
        payload: { answeredBy: starter.userId, answeredOrg: orgId, accept: true },
      });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });

      const row = await rowOf(orgId, taskId);
      expect(row).toMatchObject({ status: "refused", step: "check-answer", ledger: 0 });
      expect(row.reason).toMatch(REMOVED);
      const task = await taskOf(admin, taskId);
      expect(task).toMatchObject({ status: "cancelled", statusMessage: row.reason });
      plain(task.statusMessage);
    }, TWO_YEARS);
  }, 240_000);

  it("is cancelled when the starter was removed before their answer arrived, even though the answer says yes", async () => {
    const starter = await joinAs("authority-removed-answer@example.com", orgId, "member");
    await removeFromCompany(starter.userId, orgId);
    // The count step is skipped and the answer is delivered at once: only the check made when it arrives can stop the run.
    const { reportId, instance, done } = await startDirect(starter, orgId, async (m) => {
      await m.mockStepResult({ name: "count-orders" }, { orders: 3 });
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { answeredBy: starter.userId, answeredOrg: orgId, accept: true } });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ outcome: "refused" });
      const row = await rowOf(orgId, reportId);
      // It stopped at the check of the answer, before the imports check and before any month.
      expect(row).toMatchObject({ status: "refused", step: "check-answer", ledger: 0 });
      expect(row.reason).toMatch(REMOVED);
    } finally {
      await done();
    }
  }, 240_000);

  it.each([
    ["another member of the company", "colleague"],
    ["a user of another company", "outsider"],
  ])("is cancelled when the answer comes from %s, even though the answer says yes", async (_who, which) => {
    const starter = await joinAs(`authority-starter-${which}@example.com`, orgId, "member");
    const colleague = await joinAs(`authority-${which}@example.com`, orgId, "member");
    const answeredBy = which === "colleague" ? colleague.userId : starter.userId;
    const answeredOrg = which === "colleague" ? orgId : `not-${orgId}`;
    const { reportId, instance, done } = await startDirect(starter, orgId, async (m) => {
      await m.mockStepResult({ name: "count-orders" }, { orders: 3 });
      await m.mockEvent({ type: CONFIRM_EVENT, payload: { answeredBy, answeredOrg, accept: true } });
    });
    try {
      await instance.waitForStatus("complete");
      expect(await rowOf(orgId, reportId)).toMatchObject({ status: "refused", step: "check-answer", reason: WRONG_ANSWERER, ledger: 0 });
      expect(await taskOf(admin, reportId)).toMatchObject({ status: "cancelled", statusMessage: WRONG_ANSWERER });
    } finally {
      await done();
    }
  }, 240_000);
});

// ---------------------------------------------------------------------------

describe("a client without Tasks support asks in the chat instead", () => {
  let admin: SignedInUser;
  let orgId: string;
  const reportsOf = () => asConnector(orgId, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.sales_reports`)).rows[0]!.n);

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("plain-chat-admin@example.com"));
  });

  // Step 16: the server asks, with the same sealed confirmation as every destructive tool (src/confirm/gate.ts),
  // instead of trusting a confirm flag the model could set itself. This client declares no forms, so it gets the
  // summary and a link to the approval page. test/confirm.test.ts covers the form, test/approval.test.ts the page.
  it("is told the size, in plain words, and nothing is started, until the user has said yes", async () => {
    const before = await reportsOf();
    const { body } = await postRpcRaw<ToolResult>(
      "tools/call",
      { name: "generate_sales_report", arguments: TWO_YEARS },
      "generate_sales_report",
      admin.accessToken,
    );
    const asked = body.result!;
    expect(asked.isError, text(asked)).toBe(true);
    expect(asked.structuredContent).toBeUndefined();
    const words = text(asked);
    expect(approvalLink(words)).not.toBeNull();
    expect(words).toMatch(/This needs your confirmation first\. Nothing has been changed yet\./);
    expect(words).toMatch(/covers [\d,]+ orders/);
    expect(words).toContain("2024 to 2025");
    plain(words);
    expect(await reportsOf()).toBe(before);
  });

  it("does not take a confirm flag any more: the model can't say yes for the user", async () => {
    const { body } = await postRpcRaw<ToolResult>(
      "tools/call",
      { name: "generate_sales_report", arguments: { ...TWO_YEARS, confirm: true } },
      "generate_sales_report",
      admin.accessToken,
    );
    expect(JSON.stringify(body)).toMatch(/confirm/);
    expect(body.result?.isError ?? true).toBe(true);
  });

  it("then starts it once the user has confirmed, builds without waiting, and get_report_status shows the same progress", async () => {
    const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
    try {
      await introspector.modifyAll(async (m) => {
        await m.disableSleeps();
        await skipTwoYears(m);
      });
      // postRpc answers the question the way the user would: the tool asks, the retry says yes.
      const started = await generate(admin, false, TWO_YEARS);
      expect(started.isError, text(started)).toBeFalsy();
      expect(started.resultType).not.toBe("task");
      const { report_id } = started.structuredContent as { report_id: string };
      const [instance] = await introspector.get();

      // No question: it goes straight on to building and waits for an admin.
      await instance!.waitForStepResult({ name: "compute-report" });
      const status = await callToolAs(admin.accessToken, "get_report_status", { report_id });
      expect(status.structuredContent).toMatchObject({ state: "awaiting_approval", year: 2024, end_year: 2025 });
      expect((status.structuredContent as { summary: { end_year: number } }).summary.end_year).toBe(2025);
      expect((await rowOf(orgId, report_id)).step).not.toBe(CONFIRM_STEP);
    } finally {
      await introspector.dispose();
    }
  }, 240_000);

  it("is refused a range that runs backwards or is too long, with what to send instead", async () => {
    const backwards = await generate(admin, false, { from_year: 2025, to_year: 2024 });
    expect(backwards.isError).toBe(true);
    expect(text(backwards)).toMatch(/can't be earlier than the first year/);
    const long = await generate(admin, false, { from_year: 2000, to_year: 2025 });
    expect(long.isError).toBe(true);
    expect(text(long)).toMatch(/at most 10 years/);
    plain(text(long));
  });
});

// cancel_sales_report: the fallback for tasks/cancel, for a client (Claude, ChatGPT today) that can't
// declare the Tasks extension. The same rule as tasks/cancel, so these tests call the tool without
// declaring Tasks, and use tasks/get and the row only to check what it did.
describe("cancel_sales_report", () => {
  let admin: SignedInUser;
  let starter: SignedInUser;
  let colleague: SignedInUser;
  let outsider: SignedInUser;
  let orgId: string;

  beforeAll(async () => {
    ({ user: admin, orgId } = await adminWithCompany("cancel-admin@example.com"));
    starter = await joinAs("cancel-starter@example.com", orgId, "member");
    colleague = await joinAs("cancel-colleague@example.com", orgId, "member");
    outsider = await signInWithOAuth("cancel-outsider@example.com");
  });

  const cancelReport = (user: SignedInUser, reportId: string) => callToolAs(user.accessToken, "cancel_sales_report", { report_id: reportId });

  it("lets the starter cancel while the report asks for a yes: the row, the Workflow and the task agree, and a second cancel just says so", async () => {
    await withTask(starter, skipTwoYears, async ({ taskId }) => {
      await waitForTask(starter, taskId, "input_required");

      const result = await cancelReport(starter, taskId);
      expect(result.isError, text(result)).toBeFalsy();
      // The status card's shape: the widget shows "Report cancelled" from it.
      expect(result.structuredContent).toMatchObject({
        report_id: taskId,
        state: "refused",
        finished: true,
        task_status: "cancelled",
        reason: CANCELLED_BY_STARTER,
      });
      expect(text(result)).toContain(CANCELLED_BY_STARTER);
      plain(text(result));

      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "refused", reason: CANCELLED_BY_STARTER });
      expect(await taskOf(starter, taskId)).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_STARTER });

      // Cancelling an ended report is not an error: it says so, in plain words, and the first reason stays.
      const again = await cancelReport(starter, taskId);
      expect(again.isError, text(again)).toBeFalsy();
      expect(text(again)).toContain("nothing to cancel");
      expect(text(again)).toContain(CANCELLED_BY_STARTER);
      plain(text(again));
      expect(again.structuredContent).toMatchObject({ report_id: taskId, finished: true, task_status: "cancelled" });
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "refused", reason: CANCELLED_BY_STARTER });
    }, TWO_YEARS);
  }, 240_000);

  it("lets a company admin cancel a colleague's report that is waiting for approval, with the admin's reason", async () => {
    await withTask(starter, skipLoads, async ({ taskId, instance }) => {
      // A single year builds at once and waits for approval: cancel it there.
      await instance.waitForStepResult({ name: "compute-report" });
      expect((await taskOf(admin, taskId)).status).toBe("working");

      const result = await cancelReport(admin, taskId);
      expect(result.isError, text(result)).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ report_id: taskId, state: "refused", finished: true, reason: CANCELLED_BY_ADMIN });
      expect(text(result)).toContain(CANCELLED_BY_ADMIN);
      plain(text(result));

      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "refused", reason: CANCELLED_BY_ADMIN });
      expect(await taskOf(starter, taskId)).toMatchObject({ status: "cancelled", statusMessage: CANCELLED_BY_ADMIN });
      // A cancelled report can't be approved.
      const approve = await callToolAs(admin.accessToken, "approve_report", { report_id: taskId });
      expect(approve.isError).toBe(true);
    });
  }, 240_000);

  it("answers another company, and a colleague who didn't start it, exactly as it answers a made-up ID, and the run goes on", async () => {
    await withTask(starter, skipTwoYears, async ({ taskId }) => {
      await waitForTask(starter, taskId, "input_required");

      const madeUp = await cancelReport(starter, crypto.randomUUID());
      expect(madeUp.isError).toBe(true);
      expect(text(madeUp)).toBe(TASK_NOT_FOUND);
      for (const [who, user] of [["another company", outsider], ["a colleague", colleague]] as const) {
        const refused = await cancelReport(user, taskId);
        expect(refused.isError, who).toBe(true);
        expect(refused.structuredContent, who).toBeUndefined();
        expect(text(refused), who).toBe(TASK_NOT_FOUND);
      }

      // Nothing was touched: the run is still asking, and its Workflow was never terminated.
      expect(await rowOf(orgId, taskId)).toMatchObject({ status: "running", step: CONFIRM_STEP });
      expect((await (await testEnv.SALES_REPORT.get(taskId)).status()).status).not.toBe("terminated");
      expect((await taskOf(starter, taskId)).status).toBe("input_required");
    }, TWO_YEARS);
  }, 240_000);
});
