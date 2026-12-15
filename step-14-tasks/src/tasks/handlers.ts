import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import * as z from "zod";
import { errorCode } from "../db/client";
import {
  TASKS_EXTENSION,
  TASKS_NOT_DECLARED,
  TASK_NOT_FOUND,
  clientSupportsTasks,
  instanceStatus,
  loadOwnedReport,
  taskFields,
  taskState,
} from "../reports/tasks";
import { requireTenant } from "../tenant/context";

/**
 * The Tasks extension's methods (spec 2026-07-28), served by the same
 * per-request server as the tools.
 *
 * The SDK has no Tasks runtime of its own (its task types are the older
 * 2025-11-25 vocabulary), and @modelcontextprotocol/ext-tasks only offers a
 * client and a 2025-11-25 receiver. So the methods are registered here with
 * their own Zod schemas, and every answer is read fresh from the Workflow and
 * Neon (src/reports/tasks.ts). Nothing is stored between requests.
 *
 * Step 14 prompt 3 adds tasks/get. tasks/cancel and tasks/update come next.
 */

/** "This client didn't declare a capability the method needs" (spec: Missing Required Client Capability). */
const MISSING_CLIENT_CAPABILITY = -32021;

const GetTaskParams = z.looseObject({ taskId: z.string().max(200) });

export function registerTaskHandlers(server: McpServer, env: Env): void {
  // Tell clients, in server/discover, that this server can hand out tasks.
  server.server.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  server.server.setRequestHandler("tasks/get", { params: GetTaskParams }, async ({ taskId }, ctx) => {
    if (!clientSupportsTasks(ctx)) {
      throw new ProtocolError(MISSING_CLIENT_CAPABILITY, TASKS_NOT_DECLARED, {
        requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
      });
    }
    // The company, user and current role from the verified token, re-read from D1 for this request.
    const tenant = requireTenant(ctx);
    return logged("tasks/get", tenant, async () => {
      let report;
      try {
        report = await loadOwnedReport(env, tenant, taskId);
      } catch (error) {
        console.error(JSON.stringify({ method: "tasks/get", event: "storage_error", code: errorCode(error) }));
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          "Something went wrong while checking on the report, so we couldn't say how it is going. Please try again in a moment.",
        );
      }
      if (!report) throw new ProtocolError(ProtocolErrorCode.InvalidParams, TASK_NOT_FOUND);

      // Only now, with the run found in the caller's own company, does the ID reach the Workflow binding.
      const state = taskState(report, await instanceStatus(env, report.reportId));
      return taskFields(report, state, new Date());
    });
  });
}

/**
 * One log line per task request: method, company, user, request, outcome and
 * duration. Never the task's data or an error's message: logs are shared by
 * every company (book lessons 18.12 and 19.10).
 */
async function logged<T>(method: string, tenant: { orgId: string; userId: string; requestId: string }, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome = "error";
  try {
    const result = await run();
    outcome = "ok";
    return result;
  } finally {
    console.log(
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
