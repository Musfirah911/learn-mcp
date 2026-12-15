import { type WorkflowInstanceIntrospector, type WorkflowIntrospector, introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { stopReport } from "../src/reports/store";
import { TASKS_EXTENSION, TASKS_NOT_DECLARED, TASK_NOT_FOUND } from "../src/reports/tasks";
import { withOwnerDb } from "./db";
import { type RpcError, type ToolResult, callToolAs, orgIdOf, postRpc } from "./helpers";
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
async function generate(user: SignedInUser, withTasks: boolean) {
  const { status, body } = await postRpc<ToolResult & Partial<Task>>(
    "tools/call",
    { name: "generate_sales_report", arguments: { year: YEAR } },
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

const skipLoads = async (m: Modifier) => {
  for (let month = 1; month <= 12; month++) {
    await m.mockStepResult({ name: `load-${YEAR}-${pad(month)}` }, { orders: 0, units: 0, revenue: 0 });
  }
};

/** Starts a task through the real tool with the introspector's changes applied, and always disposes the introspector. */
async function withTask<T>(
  starter: SignedInUser,
  mocks: (m: Modifier) => Promise<void>,
  test: (run: { taskId: string; handle: ToolResult & Partial<Task>; instance: WorkflowInstanceIntrospector }) => Promise<T>,
): Promise<T> {
  const introspector = await introspectWorkflow(testEnv.SALES_REPORT as Workflow);
  try {
    await introspector.modifyAll(async (m) => {
      await m.disableSleeps();
      await m.disableRetryDelays();
      await mocks(m);
    });
    const handle = await generate(starter, true);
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
      { name: "generate_sales_report", arguments: { year: 2019 } },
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

  it("says cancelled, not refused, for a report that was cancelled", async () => {
    const { user, orgId } = await adminWithCompany("task-cancelled@example.com");
    await withTask(user, skipLoads, async ({ taskId, instance }) => {
      await instance.waitForStepResult({ name: "compute-report" });
      // What tasks/cancel will do (prompt 4): stop the row with a reason, then terminate the instance.
      const reason = "You cancelled this report, so nothing was built or published.";
      await withOwnerDb(async (db) => {
        await db.query("BEGIN");
        await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
        await stopReport(db, orgId, taskId, "refused", reason, null);
        await db.query("COMMIT");
      });
      await (await testEnv.SALES_REPORT.get(taskId)).terminate();

      const task = await taskOf(user, taskId);
      expect(task).toMatchObject({ status: "cancelled", statusMessage: reason });
      expect(JSON.stringify(task)).not.toMatch(/refused/);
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
