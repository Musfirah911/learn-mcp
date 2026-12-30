import { errorCode, forTenant } from "../db/client";
import { tenantEnvelope } from "../tenant/keys";
import type { TenantContext } from "../tenant/context";
import { storageError, toolError } from "../tools/errors";
import { yearsLabel } from "./schema";
import { countOrdersInRange, insertReport, rangeHasOrders, stopReport } from "./store";
import { tagFailure, currentTrace, withSpan, safeConsole } from "../observability";

/**
 * Starting a report run, shared by start_sales_report (step 13) and
 * generate_sales_report (step 14), so both start runs in exactly the same way:
 *
 *   1. check the company has orders in the years,
 *   2. record the run in Neon and commit (the Workflow's steps look the row up),
 *   3. create the Workflow instance, whose ID is the report's ID.
 *
 * Only after all three does a caller get the ID back. For a task that matters:
 * the spec says tasks/get must work for a taskId as soon as it is handed out.
 */
export type StartOutcome = { ok: true; reportId: string } | { ok: false; error: ReturnType<typeof toolError> };

export type ReportRequest = {
  year: number;
  /** The last year of a report over several years. Leave it out for a single year. */
  endYear?: number;
  /** The person already said yes to the size (see ReportParamsSchema), so the run doesn't ask. */
  confirmed?: boolean;
  /** The years were chosen for the user (none were given), which the "no orders" message says. */
  yearWasChosenForUser: boolean;
};

const noOrders = (request: ReportRequest) =>
  toolError(
    `Your company has no orders in ${yearsLabel(request.year, request.endYear)}${request.yearWasChosenForUser ? " (the last full year, used because no year was given)" : ""}, so there is nothing to report. Nothing was started. Choose a different year, or look at the sales by month to see which months have orders.`,
  );

export async function startReport(env: Env, tenant: TenantContext, tool: string, request: ReportRequest): Promise<StartOutcome> {
  const reportId = crypto.randomUUID();
  const { year, endYear, confirmed } = request;

  try {
    if (!(await forTenant(env, tenant, (db) => rangeHasOrders(db, tenant.orgId, year, endYear ?? year)))) {
      return { ok: false, error: noOrders(request) };
    }
    await forTenant(env, tenant, (db) => insertReport(db, tenant.orgId, { reportId, createdBy: tenant.userId, year, endYear }));
  } catch (error) {
    return { ok: false, error: storageError(tool, error, "Nothing was started. Please try again in a moment.") };
  }

  // The company and user come from the verified context, through the tenant
  // envelope, never from the tool's input.
  try {
    const params = { tenant: tenantEnvelope(tenant), year, ...(endYear === undefined ? {} : { endYear }), ...(confirmed ? { confirmed: true } : {}) };
    const trace = currentTrace();
    await withSpan("workflow.create", { "request.id": tenant.requestId, "report.id": reportId }, () =>
      env.SALES_REPORT.create({ id: reportId, params: { ...params, ...trace } }),
    );
  } catch (error) {
    // Mark the run failed so nobody sees it running for ever.
    safeConsole.error(JSON.stringify({ tool, event: "workflow_create_failed", code: errorCode(error) }));
    await forTenant(env, tenant, (db) =>
      stopReport(db, tenant.orgId, reportId, "failed", "The report could not be started. Start it again.", null),
    ).catch(() => {});
    return {
      ok: false,
      error: tagFailure(toolError("The report couldn't be started because of a problem on our side, so nothing is running. Please try again in a moment."), "error", "workflow"),
    };
  }

  return { ok: true, reportId };
}

/**
 * The size of a report over several years, for a client that can't be asked
 * mid-run: it is shown the size first, and starts the run again once the
 * person says yes. The same checks as startReport's, but nothing is recorded.
 */
export type SizeOutcome = { ok: true; orders: number } | { ok: false; error: ReturnType<typeof toolError> };

export async function measureReport(env: Env, tenant: TenantContext, tool: string, request: ReportRequest): Promise<SizeOutcome> {
  const { year, endYear } = request;
  try {
    return await forTenant(env, tenant, async (db): Promise<SizeOutcome> => {
      if (!(await rangeHasOrders(db, tenant.orgId, year, endYear ?? year))) return { ok: false, error: noOrders(request) };
      return { ok: true, orders: await countOrdersInRange(db, tenant.orgId, year, endYear ?? year) };
    });
  } catch (error) {
    return { ok: false, error: storageError(tool, error, "Nothing was started. Please try again in a moment.") };
  }
}
