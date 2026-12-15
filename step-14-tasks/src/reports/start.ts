import { errorCode, forTenant } from "../db/client";
import { tenantEnvelope } from "../tenant/keys";
import type { TenantContext } from "../tenant/context";
import { storageError, toolError } from "../tools/errors";
import { insertReport, stopReport, yearHasOrders } from "./store";

/**
 * Starting a report run, shared by start_sales_report (step 13) and
 * generate_sales_report (step 14), so both start runs in exactly the same way:
 *
 *   1. check the company has orders in the year,
 *   2. record the run in Neon and commit (the Workflow's steps look the row up),
 *   3. create the Workflow instance, whose ID is the report's ID.
 *
 * Only after all three does a caller get the ID back. For a task that matters:
 * the spec says tasks/get must work for a taskId as soon as it is handed out.
 */
export type StartOutcome = { ok: true; reportId: string } | { ok: false; error: ReturnType<typeof toolError> };

export async function startReport(
  env: Env,
  tenant: TenantContext,
  tool: string,
  year: number,
  yearWasChosenForUser: boolean,
): Promise<StartOutcome> {
  const reportId = crypto.randomUUID();

  try {
    if (!(await forTenant(env, tenant, (db) => yearHasOrders(db, tenant.orgId, year)))) {
      return {
        ok: false,
        error: toolError(
          `Your company has no orders in ${year}${yearWasChosenForUser ? " (the last full year, used because no year was given)" : ""}, so there is nothing to report. Nothing was started. Choose a different year, or look at the sales by month to see which months have orders.`,
        ),
      };
    }
    await forTenant(env, tenant, (db) => insertReport(db, tenant.orgId, { reportId, createdBy: tenant.userId, year }));
  } catch (error) {
    return { ok: false, error: storageError(tool, error, "Nothing was started. Please try again in a moment.") };
  }

  // The company and user come from the verified context, through the tenant
  // envelope, never from the tool's input.
  try {
    await env.SALES_REPORT.create({ id: reportId, params: { tenant: tenantEnvelope(tenant), year } });
  } catch (error) {
    // Mark the run failed so nobody sees it running for ever.
    console.error(JSON.stringify({ tool, event: "workflow_create_failed", code: errorCode(error) }));
    await forTenant(env, tenant, (db) =>
      stopReport(db, tenant.orgId, reportId, "failed", "The report could not be started. Start it again.", null),
    ).catch(() => {});
    return {
      ok: false,
      error: toolError("The report couldn't be started because of a problem on our side, so nothing is running. Please try again in a moment."),
    };
  }

  return { ok: true, reportId };
}
