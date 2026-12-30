import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { withStores } from "../db/stores";
import { type Db, type DbEnv, forTenant } from "../db/client";
import { type ResolveEnv, currentRole, resolveForWork } from "../tenant/resolve";
import { type ServiceIdentity, serviceIdentity, serviceWork } from "../tenant/service";
import type { TenantEnvelope } from "../tenant/keys";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalPayload,
  ApprovalPayloadSchema,
  CHECK_ANSWER_STEP,
  CONFIRM_CHUNK,
  CONFIRM_CHUNKS,
  CONFIRM_EVENT,
  CONFIRM_STEP,
  type ConfirmPayload,
  ConfirmPayloadSchema,
  DECLINED,
  IMPORT_CHECKS,
  NOBODY_CONFIRMED,
  type ReportParams,
  ReportParamsSchema,
  type ReportStatus,
  STATUS_IN_WORDS,
  WRONG_ANSWERER,
  reportYears,
  stageInWords,
} from "./schema";
import {
  buildSummary,
  countOrdersInRange,
  findReport,
  loadMonth,
  loadYearMonth,
  publishReport,
  runningImports,
  saveSummary,
  setStep,
  stopReport,
} from "./store";
import { originAttributes, withSpan, safeConsole } from "../observability";

/**
 * generate_sales_report: a year-end report built in stages, then published
 * only after an admin approves it.
 *
 * How a Workflow runs: every step.do(name, ...) saves what it returns. If the
 * run is interrupted (a crash, a redeploy, or the days it waits for approval),
 * the engine calls run() again from the top, and each step that already
 * finished hands back its saved result instead of running again. So three
 * rules shape this file:
 *
 *   1. Step names are fixed ("load-2025-07"), never built from the time or a
 *      random value: the name is how a saved result is found.
 *   2. A step may run twice (a retry), so each one is idempotent: the ledger
 *      rows are upserted by key, and status changes only move a run forward.
 *   3. A step returns a few numbers, never the data. A saved result is capped
 *      at 1 MiB, so the data goes into Neon (sales_report_lines) and the next
 *      step reads it from there.
 *
 * A report over several years first asks. It counts the orders, then waits
 * (step.waitForEvent) for the starter's answer, which tasks/update sends. The
 * wait is made of 15-minute chunks, and after each chunk that ends with no
 * answer the starter's membership is read again, so a user removed while the
 * question is open ends the run within 15 minutes. The answer is checked again
 * when it arrives: who sent it, for which company, and whether the starter is
 * still a member. Nothing is built until all of that passes.
 *
 * Who it acts for: the params carry the step 7 tenant envelope. Every step
 * starts by re-reading the starter's membership from D1 (resolveForWork),
 * which also gives it the branded context forTenant needs. The one
 * consequential action, publishing, re-checks the rights of BOTH people in the
 * same step as the write: a step's result is cached, so a separate "is the
 * approver still an admin?" step would replay a stale yes.
 */

type WorkflowEnv = DbEnv & ResolveEnv;

/**
 * Retries for a step that talks to the database. The default (5 tries, 10 s
 * apart, 10 minutes each) is more patient than a single short query needs;
 * these give a sleeping Neon branch about two minutes to wake up, and a hung
 * query only one minute before it is tried again.
 */
const DATA_STEP: WorkflowStepConfig = {
  retries: { limit: 4, delay: "10 seconds", backoff: "exponential" },
  timeout: "1 minute",
};

const pad = (month: number) => String(month).padStart(2, "0");

/**
 * A step that stops the run on purpose returns this instead of its result: the
 * starter was removed, or the report is no longer in the status the step
 * expects. It is returned, not thrown, for two reasons. A stop isn't a fault, so
 * it must not use up retries or end the instance as errored. And the engine
 * doesn't hand a step's error back to run() with its custom name, so run()
 * couldn't tell a stop from a fault; a returned value it can.
 */
type Stopped = { stopped: string };
const isStopped = (result: unknown): result is Stopped => typeof result === "object" && result !== null && "stopped" in result;

/** The fixed name of the step that records each way a run can end without a report. */
const RECORD_STEP = { failed: "record-failure", refused: "record-refusal", expired: "record-expired" } as const;

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ outcome: string }> {
    // The instance ID is the report's ID (start_sales_report created the row first).
    const reportId = event.instanceId;
    // The year is whatever the params say, fixed when the run was started, so the step names built from it
    // ("load-2025-07") are the same on every replay. Nothing here reads the clock to choose it.
    const params = ReportParamsSchema.parse(event.payload);
    const { tenant, trace } = params;
    // One span per run() call, carrying the request that started the report.
    return withStores(this.env, (work) => this.ctx.waitUntil(work), (env) =>
      withSpan("workflow.run", { ...originAttributes(tenant.requestId, trace), "report.id": reportId }, () =>
        this.build(env, step, reportId, params),
      ),
    );
  }

  private async build(env: Env, step: WorkflowStep, reportId: string, params: ReportParams): Promise<{ outcome: string }> {
    const { tenant, year, endYear, confirmed } = params;
    // Where the run is, for the failure record. Only control flow assigns it,
    // so a replay rebuilds it exactly.
    let stage = "starting";

    // Ends the run as refused: records why, then finishes as a normal outcome, not a fault.
    const refuse = async (reason: string): Promise<{ outcome: string }> => {
      const at = stage;
      await step.do(RECORD_STEP.refused, DATA_STEP, () => recordStop(env, tenant, reportId, "refused", reason, at));
      return { outcome: "refused" };
    };

    // Before anything is built, a report over several years asks the person who started it. A
    // single year, and a report the person already confirmed in the chat, go straight on.
    const askFirst = async (last: number): Promise<{ outcome: string } | null> => {
      stage = "count-orders";
      const counted = await step.do("count-orders", DATA_STEP, () =>
        inRun(env, tenant, reportId, "count-orders", ["running"], async (db) => {
          const orders = await countOrdersInRange(db, tenant.orgId, year, last);
          // From here until the answer, the row says the run is waiting for one: tasks/get shows input_required.
          await setStep(db, tenant.orgId, reportId, CONFIRM_STEP);
          return { orders };
        }, BEFORE_BUILDING),
      );
      if (isStopped(counted)) return refuse(counted.stopped);

      let answer: unknown = null;
      for (let chunk = 1; chunk <= CONFIRM_CHUNKS; chunk++) {
        stage = CONFIRM_STEP;
        const heard = await step
          .waitForEvent<ConfirmPayload>(`wait-for-confirmation-${chunk}`, { type: CONFIRM_EVENT, timeout: CONFIRM_CHUNK })
          .catch(() => null);
        if (heard) {
          answer = heard.payload;
          break;
        }
        // No answer in this chunk: is the person who started the report still a member?
        const name = `check-member-${chunk}`;
        stage = name;
        const member = await step.do(name, DATA_STEP, () =>
          inRun(env, tenant, reportId, name, ["running"], async (db) => {
            await setStep(db, tenant.orgId, reportId, CONFIRM_STEP);
            return { member: true };
          }, BEFORE_BUILDING),
        );
        if (isStopped(member)) return refuse(member.stopped);
      }
      if (answer === null) {
        stage = "record-unconfirmed";
        await step.do("record-unconfirmed", DATA_STEP, () =>
          recordStop(env, tenant, reportId, "expired", NOBODY_CONFIRMED, CONFIRM_STEP),
        );
        return { outcome: "expired" };
      }

      // The answer has arrived. In one step: the starter must still be a member (inRun reads D1 now),
      // and the answer must come from that starter in that company, and say yes.
      stage = CHECK_ANSWER_STEP;
      const checked = await step.do(CHECK_ANSWER_STEP, DATA_STEP, () =>
        inRun(env, tenant, reportId, CHECK_ANSWER_STEP, ["running"], async () => judgeAnswer(tenant, answer), BEFORE_BUILDING),
      );
      if (isStopped(checked)) return refuse(checked.stopped);
      return null;
    };

    try {
      if (endYear !== undefined && !confirmed) {
        const ended = await askFirst(endYear);
        if (ended) return ended;
      }

      // 1. Step 12's imports land in the background. Give any that are still
      // running a few minutes to finish, so their orders are in the report.
      // step.sleep is a durable pause: the run uses no CPU while it waits and
      // survives a redeploy.
      let pending = 0;
      for (let check = 1; check <= IMPORT_CHECKS; check++) {
        const name = `check-imports-${check}`;
        stage = name;
        const checked = await step.do(name, DATA_STEP, () =>
          inRun(env, tenant, reportId, name, ["running"], async (db) => ({ pending: await runningImports(db, tenant.orgId) })),
        );
        if (isStopped(checked)) return refuse(checked.stopped);
        pending = checked.pending;
        if (pending === 0 || check === IMPORT_CHECKS) break;
        const wait = `wait-for-imports-${check}`;
        stage = wait;
        await step.sleep(wait, "1 minute");
      }

      // 2. One step per month: a page the Workflow can resume after. A report over several years
      // writes to the ledger that has the year in its key; a single year keeps the original.
      for (const y of reportYears(year, endYear)) {
        for (let month = 1; month <= 12; month++) {
          const name = `load-${y}-${pad(month)}`;
          stage = name;
          const loaded = await step.do(name, DATA_STEP, () =>
            inRun(env, tenant, reportId, name, ["running"], (db) =>
              endYear === undefined ? loadMonth(db, tenant.orgId, reportId, y, month) : loadYearMonth(db, tenant.orgId, reportId, y, month),
            ),
          );
          if (isStopped(loaded)) return refuse(loaded.stopped);
        }
      }

      // 3. Add the months up and save the finished report.
      stage = "compute-report";
      const note =
        pending > 0
          ? `${pending} order import${pending === 1 ? " was" : "s were"} still running when this report was built, so orders still waiting in the queue are not included.`
          : null;
      const computed = await step.do("compute-report", DATA_STEP, () =>
        inRun(env, tenant, reportId, "compute-report", ["running", "awaiting_approval"], async (db) => {
          const summary = await buildSummary(db, tenant.orgId, reportId, year, note, endYear);
          await saveSummary(db, tenant.orgId, reportId, summary);
          return { orders: summary.totals.orders, revenue: summary.totals.revenue };
        }),
      );
      if (isStopped(computed)) return refuse(computed.stopped);

      // 4. Wait for an admin. The run sleeps here, using nothing, until
      // approve_report sends the event (one sent early is held until now). If
      // nobody does in time the wait throws, which here just means "expired".
      stage = "wait-for-approval";
      const approval = await step
        .waitForEvent<ApprovalPayload>("wait-for-approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT })
        .catch(() => null);
      if (!approval) {
        stage = RECORD_STEP.expired;
        await step.do(RECORD_STEP.expired, DATA_STEP, () =>
          recordStop(env, tenant, reportId, "expired", `Nobody approved the report within ${APPROVAL_TIMEOUT}, so it was not published. Start a new report if it is still needed.`, "wait-for-approval"),
        );
        return { outcome: "expired" };
      }

      // 5. Publish, re-checking both people's rights first (see publish below).
      stage = "publish-report";
      return await step.do("publish-report", DATA_STEP, () => publish(env, tenant, reportId, approval.payload));
    } catch (error) {
      // A step ran out of retries. Record it for get_report_status in words a
      // user can act on (never the raw error, which can quote a company's rows),
      // then rethrow so the instance shows as errored in `cf workflows`.
      const failedAt = stage;
      await step.do(RECORD_STEP.failed, DATA_STEP, () =>
        recordStop(
          env,
          tenant,
          reportId,
          "failed",
          `While ${stageInWords(failedAt)}, the report kept running into a problem, so it was not finished and nothing was published. Start a new report in a moment.`,
          failedAt,
        ),
      );
      throw error;
    }
  }
}

/**
 * One log line per step attempt: company, user, request, report, step, outcome
 * and duration. Never the rows, the figures, a name or an error's message: those
 * can hold a company's data, and logs are shared by every company (book lessons
 * 18.12 and 19.10). Same idea as the tool_call line in src/tenant/tool.ts.
 */
async function logged<T>(
  tenant: TenantEnvelope,
  reportId: string,
  step: string,
  run: () => Promise<T>,
  outcomeOf: (result: T) => string = (result) => (isStopped(result) ? "stopped" : "ok"),
  service?: ServiceIdentity<"report-recorder">,
): Promise<T> {
  const started = Date.now();
  let outcome = "error";
  try {
    const result = await withSpan("workflow.step", { "step.name": step, "report.id": reportId, "request.id": tenant.requestId }, run);
    outcome = outcomeOf(result);
    return result;
  } catch (error) {
    throw error;
  } finally {
    safeConsole.log(
      JSON.stringify({
        event: "report_step",
        step,
        reportId,
        orgId: tenant.orgId,
        // Who did it: the person the step acts for, or the service identity of a step that acts for no one
        // (then the person is only `startedBy`). SECURITY.md R11.
        ...(service ? { actor: service.actor, startedBy: tenant.userId } : { userId: tenant.userId, actor: `user:${tenant.userId}` }),
        requestId: tenant.requestId,
        outcome,
        durationMs: Date.now() - started,
      }),
    );
  }
}

/**
 * The shared start of every data step: the starter's membership re-read now,
 * then the run's row checked inside the company's own transaction.
 *
 * It stops (returns Stopped, because trying again would stop again) if the
 * company can't be served, the starter is no longer a member, or the row isn't
 * a run of this user in this company that is still in a status the step expects.
 */
async function inRun<T>(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  stepName: string,
  allowed: ReportStatus[],
  work: (db: Db) => Promise<T>,
  when: When = DURING_BUILD,
): Promise<T | Stopped> {
  return logged(tenant, reportId, stepName, () => inRunUnlogged(env, tenant, reportId, stepName, allowed, work, when));
}

/**
 * Whether a stop happens while the run is still asking its question (nothing
 * built yet) or while it builds, which changes what its message says was done.
 */
type When = { nothingDone: string; word: string };
const DURING_BUILD: When = { nothingDone: "Nothing was published.", word: "stopped" };
const BEFORE_BUILDING: When = { nothingDone: "Nothing was built.", word: "cancelled" };

async function inRunUnlogged<T>(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  stepName: string,
  allowed: ReportStatus[],
  work: (db: Db) => Promise<T>,
  when: When,
): Promise<T | Stopped> {
  const resolved = await resolveForWork(env, tenant);
  if ("refused" in resolved) {
    return {
      stopped: `The report was ${when.word} because your company's data can't be reached right now, so it was not finished. ${when.nothingDone} Start a new report later.`,
    };
  }
  if (resolved.role === null) {
    return {
      stopped: `The report was ${when.word} because the person who started it is no longer a member of the company, so it was not finished. ${when.nothingDone} Ask a current member to start a new report if it is still needed.`,
    };
  }
  return forTenant(env, resolved.company, async (db): Promise<T | Stopped> => {
    const row = await findReport(db, tenant.orgId, reportId);
    // Row-level security hides another company's run, so this also covers a
    // run started for a company that isn't the one the envelope names.
    if (!row || row.createdBy !== tenant.userId) {
      return {
        stopped: `The report was ${when.word} because its records don't match the person and company it was started for. ${when.nothingDone} Start a new report.`,
      };
    }
    if (!allowed.includes(row.status)) {
      return { stopped: `The report was ${when.word} because it ${STATUS_IN_WORDS[row.status]}, so there was nothing more to do.` };
    }
    await setStep(db, tenant.orgId, reportId, stepName);
    return work(db);
  });
}

/**
 * Judges the answer that woke the run: a Stopped carrying the reason when the
 * run must not go on, { accepted: true } when it may. The
 * answer is checked, not trusted: even though tasks/update only sends it for
 * the starter, the run compares who and which company on its own.
 */
function judgeAnswer(tenant: TenantEnvelope, payload: unknown): Stopped | { accepted: true } {
  const answer = ConfirmPayloadSchema.safeParse(payload);
  if (!answer.success || answer.data.answeredBy !== tenant.userId || answer.data.answeredOrg !== tenant.orgId) {
    return { stopped: WRONG_ANSWERER };
  }
  return answer.data.accept ? { accepted: true } : { stopped: DECLINED };
}

/**
 * The one consequential action: publish the approved report.
 *
 * Days may have passed since the report was started and since it was
 * approved, so both rights are read again here, from D1, right before the
 * write and inside the same step. If either person has lost theirs the report
 * is refused with the reason, and nothing is published.
 *   - the starter must still be a member of the company,
 *   - the approver must still be an admin of it.
 * The approver comes from the event approve_report sent, which took it from
 * the verified token; nobody can name an approver in a tool's input.
 */
async function publish(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  payload: unknown,
): Promise<{ outcome: "published" | "refused" | "not_published" }> {
  return logged(tenant, reportId, "publish-report", () => publishUnlogged(env, tenant, reportId, payload), (r) => r.outcome);
}

async function publishUnlogged(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  payload: unknown,
): Promise<{ outcome: "published" | "refused" | "not_published" }> {
  const approval = ApprovalPayloadSchema.safeParse(payload);
  // Only the company's placement is needed here; who may publish is read below, right before the write.
  const starter = await resolveForWork(env, tenant);
  if ("refused" in starter) return { outcome: "not_published" };

  return forTenant(env, starter.company, async (db) => {
    const row = await findReport(db, tenant.orgId, reportId);
    if (!row || row.createdBy !== tenant.userId) return { outcome: "not_published" as const };

    // Opening the connection and reading the row can take seconds (a sleeping database), and the report was
    // approved after days of waiting. So both people are read from D1 again here, after both, right before the
    // write and in the same transaction. If either has lost their right, nothing is published (SECURITY.md R11).
    const who = await whoMayPublish(env, tenant, approval);
    if ("refusal" in who) {
      await stopReport(db, tenant.orgId, reportId, "refused", who.refusal, "publish-report");
      return { outcome: "refused" as const };
    }
    const status = await publishReport(db, tenant.orgId, reportId, who.approverId);
    return { outcome: status === "published" ? ("published" as const) : ("not_published" as const) };
  });
}

/** The approver to record, or the plain reason the report must not be published. Reads both people from D1 now. */
export async function whoMayPublish(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  approval: ReturnType<typeof ApprovalPayloadSchema.safeParse>,
): Promise<{ approverId: string } | { refusal: string }> {
  if ((await currentRole(env.AUTH_DB, tenant.userId, tenant.orgId)) === null) {
    return {
      refusal:
        "The report was not published because the person who started it is no longer a member of the company. Ask a current admin to start a new report.",
    };
  }
  if (!approval.success) {
    return { refusal: "The report was not published because the approval didn't say who gave it. Ask an admin to approve it again." };
  }
  if ((await currentRole(env.AUTH_DB, approval.data.approverId, tenant.orgId)) !== "admin") {
    return {
      refusal:
        "The report was not published because the person who approved it is no longer an admin of the company. Ask a current admin to start a new report and approve it.",
    };
  }
  return { approverId: approval.data.approverId };
}

/**
 * Records that a run ended without a report. It acts for no person, so it
 * runs as its own service identity, `service:report-recorder` (src/tenant/service.ts),
 * and checks no role: it only writes a reason into the company's own row, and only
 * for a run that company really has and this user started. Its one permitted
 * action is recording that stop; it can never publish.
 */
async function recordStop(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  status: "failed" | "refused" | "expired",
  reason: string,
  step: string,
): Promise<{ outcome: string }> {
  return logged(
    tenant,
    reportId,
    RECORD_STEP[status],
    () => recordStopUnlogged(env, tenant, reportId, status, reason, step),
    (r) => r.outcome,
    serviceIdentity("report-recorder", tenant),
  );
}

async function recordStopUnlogged(
  env: WorkflowEnv,
  tenant: TenantEnvelope,
  reportId: string,
  status: "failed" | "refused" | "expired",
  reason: string,
  step: string,
): Promise<{ outcome: string }> {
  const service = await serviceWork(env, tenant, "report-recorder");
  if ("refused" in service) return { outcome: "unrecorded" };
  return forTenant(env, service.company, async (db) => {
    const row = await findReport(db, tenant.orgId, reportId);
    if (!row || row.createdBy !== tenant.userId) return { outcome: "unrecorded" };
    service.allow("record_report_stop");
    await stopReport(db, tenant.orgId, reportId, status, reason, step);
    return { outcome: status };
  });
}
