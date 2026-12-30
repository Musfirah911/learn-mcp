import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode, forTenant } from "../db/client";
import { CONFIRM_EVENT, type ConfirmPayload } from "../reports/schema";
import { claimConfirmation, countOrdersInRange, releaseConfirmation } from "../reports/store";
import {
  ANSWER_NOT_ALLOWED,
  CANCEL_FAILED,
  CANCEL_NOT_ALLOWED,
  TASKS_EXTENSION,
  TASKS_NOT_DECLARED,
  TASK_NOT_FOUND,
  type TaskAccess,
  cancelOpenReport,
  clientSupportsTasks,
  confirmationKey,
  instanceStatus,
  loadOwnedReport,
  taskFields,
  taskState,
  waitingForAnswer,
} from "../reports/tasks";
import type { ReportView } from "../reports/store";
import { type TenantContext, requireTenant } from "../tenant/context";
import { currentRole } from "../tenant/resolve";
import { withSpan, safeConsole } from "../observability";

/**
 * The Tasks extension's methods (spec 2026-07-28), served by the same
 * per-request server as the tools: tasks/get, tasks/update and tasks/cancel.
 * The spec has no tasks/list and no tasks/result.
 *
 * The SDK has no Tasks runtime of its own (its task types are the older
 * 2025-11-25 vocabulary), and @modelcontextprotocol/ext-tasks only offers a
 * client and a 2025-11-25 receiver. So the methods are registered here with
 * their own Zod schemas, and every answer is read fresh from the Workflow and
 * Neon (src/reports/tasks.ts). Nothing is stored between requests.
 *
 * Every one of them starts the same way: the client must have declared the
 * extension on this request, the caller's company, user and role come from the
 * verified token (re-read from D1 now), and the task ID is looked up inside the
 * caller's own company before it can reach the Workflow binding.
 */

/** "This client didn't declare a capability the method needs" (spec: Missing Required Client Capability). */
const MISSING_CLIENT_CAPABILITY = -32021;

const TaskParams = z.looseObject({ taskId: z.string().max(200) });
/** One answer to the elicitation form: accept (with the form's values), decline or cancel. */
const ElicitationAnswer = z.looseObject({
  action: z.enum(["accept", "decline", "cancel"]),
  // Only the one field the question asks for; anything else the client adds is dropped, not kept.
  content: z.object({ confirm: z.boolean().optional() }).optional(),
});

/** The form has one question, so a reply with many answers isn't a reply to it. */
const MAX_ANSWERS = 10;

export function registerTaskHandlers(server: McpServer, env: Env): void {
  // Tell clients, in server/discover, that this server can hand out tasks.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: TaskParams }, async ({ taskId }, ctx) => {
    const tenant = tenantForTaskRequest(ctx);
    return logged("tasks/get", tenant, async () => {
      const report = await ownedOrThrow(env, tenant, taskId, "manage", "tasks/get", CHECK_FAILED);
      // Only now, with the run found in the caller's own company, does the ID reach the Workflow binding.
      const instance = await instanceStatus(env, report.reportId);
      // The size in the question is counted now, only while the question is open. If the count fails
      // the question is still asked, without a number.
      const orders = waitingForAnswer(report)
        ? await forTenant(env, tenant, (db) => countOrdersInRange(db, tenant.orgId, report.year, report.endYear ?? report.year)).catch(() => null)
        : null;
      return taskFields(report, taskState(report, instance, orders), new Date());
    });
  });

  server.server.setRequestHandler("tasks/update", { params: TaskParams }, async ({ taskId }, ctx) => {
    const tenant = tenantForTaskRequest(ctx);
    // The SDK lifts `inputResponses` out of the params before the handler runs (they are the same
    // multi-round-trip field a retried tool call carries). They are keyed by the IDs of the questions
    // the task asked, and come from the client: untrusted until read below.
    const inputResponses = ctx.mcpReq.inputResponses;
    if (inputResponses && Object.keys(inputResponses).length > MAX_ANSWERS) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, "That reply holds far more answers than the report asked for, so it was ignored. Nothing was changed.");
    }
    return logged("tasks/update", tenant, async () => {
      // Only the person who started the report may answer its question: not an admin, not a colleague.
      const report = await ownedOrThrow(env, tenant, taskId, "answer", "tasks/update", ANSWER_FAILED);

      // The spec says to ignore an answer to a question that isn't open (unknown, already
      // answered, or the task isn't asking right now), and to acknowledge it all the same.
      const accept = readAnswer(report, inputResponses);
      if (accept === null) return {};
      if (!waitingForAnswer(report)) return {};

      // The guard read this person's membership when the request began. Read it again right before the write
      // (SECURITY.md R11): someone removed since then must not answer for the company.
      if (!(await stillMember(env, tenant))) throw new ProtocolError(ProtocolErrorCode.InvalidParams, ANSWER_NOT_ALLOWED);

      // Take the question first, in one atomic UPDATE: the first answer wins, and the question isn't offered
      // again while the run checks it. If the event can't be sent the question is put back.
      let claimed: boolean;
      try {
        claimed = await forTenant(env, tenant, (db) => claimConfirmation(db, tenant.orgId, report.reportId));
      } catch (error) {
        safeConsole.error(JSON.stringify({ method: "tasks/update", event: "storage_error", code: errorCode(error) }));
        throw new ProtocolError(ProtocolErrorCode.InternalError, ANSWER_FAILED);
      }
      if (!claimed) return {};

      // The answerer and company are the verified caller's, never taken from the request. The run
      // checks them again, and that the starter is still a member, when it wakes.
      const payload: ConfirmPayload = { answeredBy: tenant.userId, answeredOrg: tenant.orgId, accept };
      try {
        await withSpan("workflow.send_event", { "request.id": tenant.requestId }, async () => (await env.SALES_REPORT.get(report.reportId)).sendEvent({ type: CONFIRM_EVENT, payload }));
      } catch (error) {
        safeConsole.error(JSON.stringify({ method: "tasks/update", event: "send_event_failed", code: errorCode(error) }));
        await forTenant(env, tenant, (db) => releaseConfirmation(db, tenant.orgId, report.reportId)).catch(() => {});
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Your answer couldn't be passed on to the report because of a problem on our side, so nothing changed. Please answer again in a moment.",
        );
      }
      return {};
    });
  });

  server.server.setRequestHandler("tasks/cancel", { params: TaskParams }, async ({ taskId }, ctx) => {
    const tenant = tenantForTaskRequest(ctx);
    return logged("tasks/cancel", tenant, async () => {
      // The person who started it, or a company admin.
      const report = await ownedOrThrow(env, tenant, taskId, "manage", "tasks/cancel", CANCEL_FAILED);
      // The same rule as the cancel_sales_report tool, including the fresh read of the caller's membership and
      // role right before the change. A task that has already ended is acknowledged, and nothing changes.
      try {
        const cancelled = await cancelOpenReport(env, tenant, report, { method: "tasks/cancel" });
        if (cancelled === "not_allowed") throw new ProtocolError(ProtocolErrorCode.InvalidParams, CANCEL_NOT_ALLOWED);
      } catch (error) {
        if (error instanceof ProtocolError) throw error;
        safeConsole.error(JSON.stringify({ method: "tasks/cancel", event: "storage_error", code: errorCode(error) }));
        throw new ProtocolError(ProtocolErrorCode.InternalError, CANCEL_FAILED);
      }
      return {};
    });
  });
}

/** True while the caller is still a member of their company, read from D1 now. Fails closed: an error is "not a member". */
async function stillMember(env: Env, tenant: TenantContext): Promise<boolean> {
  try {
    return (await currentRole(env.AUTH_DB, tenant.userId, tenant.orgId)) !== null;
  } catch (error) {
    safeConsole.error(JSON.stringify({ method: "tasks/update", event: "membership_check_failed", code: errorCode(error) }));
    return false;
  }
}

export const TASK_FAILED =
  "Something unexpected went wrong with the report request, so it may not have finished. Please check how the report is going before you try again.";
const CHECK_FAILED =
  "Something went wrong while checking on the report, so we couldn't say how it is going. Please try again in a moment.";
const ANSWER_FAILED = "Something went wrong while checking on the report, so your answer wasn't passed on. Please answer again in a moment.";

/**
 * What every task method checks first: the client declared the extension on this
 * request, and there is a verified caller (company, user and current role).
 */
function tenantForTaskRequest(ctx: Parameters<typeof clientSupportsTasks>[0] & Parameters<typeof requireTenant>[0]): TenantContext {
  if (!clientSupportsTasks(ctx)) {
    throw new ProtocolError(MISSING_CLIENT_CAPABILITY, TASKS_NOT_DECLARED, {
      requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
    });
  }
  return requireTenant(ctx);
}

/**
 * The run behind the task ID, or the one reply for every ID the caller can't use:
 * a made-up one, another company's, a colleague's, or (for answering) an
 * admin's own view of someone else's. A storage problem is a different, honest reply.
 */
async function ownedOrThrow(
  env: Env,
  tenant: TenantContext,
  taskId: string,
  access: TaskAccess,
  method: string,
  storageMessage: string,
): Promise<ReportView> {
  let report: ReportView | null;
  try {
    report = await loadOwnedReport(env, tenant, taskId, access);
  } catch (error) {
    safeConsole.error(JSON.stringify({ method, event: "storage_error", code: errorCode(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, storageMessage);
  }
  if (!report) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);
  return report;
}

/**
 * The answer to this report's question: true to build it, false to cancel it, or
 * null if there is nothing to act on (no answer to this task's question, or one
 * we can't read: the question stays open).
 */
function readAnswer(report: ReportView, responses: Record<string, unknown> | undefined): boolean | null {
  const answer = ElicitationAnswer.safeParse(responses?.[confirmationKey(report.reportId)]);
  if (!answer.success) return null;
  if (answer.data.action !== "accept") return false;
  return answer.data.content?.confirm ?? null;
}

/**
 * One log line per task request: method, company, user, request, outcome and
 * duration. Never the task's data or an error's message: logs are shared by
 * every company (book lessons 18.12 and 19.10).
 */
export async function logged<T>(method: string, tenant: { orgId: string; userId: string; requestId: string }, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome = "error";
  try {
    const result = await run();
    outcome = "ok";
    return result;
  } catch (error) {
    // Our own refusals are already in plain words. Anything else would reach the client with its raw message
    // (SECURITY.md R8), so it is replaced, and only its code is logged.
    if (error instanceof ProtocolError) throw error;
    safeConsole.error(JSON.stringify({ event: "task_request_failed", method, requestId: tenant.requestId, code: errorCode(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, TASK_FAILED);
  } finally {
    safeConsole.log(
      JSON.stringify({
        event: "task_request",
        method,
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
        outcome,
        durationMs: Date.now() - started,
      }),
    );
  }
}
