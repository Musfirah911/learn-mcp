import { TenantContextSchema, type TenantContext } from "./context";
import type { TenantEnvelope } from "./keys";
import { type ResolveEnv, placementOf } from "./resolve";

/**
 * The identity of background work that has no person behind it (SECURITY.md
 * R11, and the "Authority at run time" rule in AGENTS.md).
 *
 * Work done for a person (an import, a report) re-reads that person's
 * membership and role right before each consequential action. Some work is
 * not done for anyone: the dead-letter consumers record that a message ran out
 * of tries, the event fan-out hands a recorded event to the company's current
 * members, the daily sweep tidies old rows. Running those under the identity
 * of whoever happened to start the original work would be wrong twice: the
 * person may be gone, and their name would be in the log for something they
 * never did.
 *
 * So each such job has its own identity, `service:<job>`, and a short list of
 * the actions it may take. The list is the job's least scope: before a write,
 * the job calls `allow(action)`, and an action not on its list throws. The
 * database cannot enforce this itself (every job connects as the same
 * connector role, kept to one company by row-level security), so this is the
 * guard, and the log's `actor` field is the record.
 */
export const SERVICE_JOBS = {
  // Marks the rows of an import message that ran out of retries as failed. It never writes an order.
  "import-dlq": ["mark_import_rows_failed"],
  // Hands one recorded event to the company's members, marks it published, and tidies as it goes. It never writes an order.
  "event-fanout": ["publish_event", "mark_event_published", "delete_old_events", "requeue_lost_events", "drop_departed_subscribers"],
  // The daily tidy: old events out, lost events back on the queue, people who left dropped.
  "event-sweep": ["delete_old_events", "requeue_lost_events", "drop_departed_subscribers"],
  // Records that a webhook delivery ran out of retries.
  "event-dlq": ["record_delivery_failed"],
  // Records, in a report's own row, that its run ended without a report (failed, refused or expired).
  "report-recorder": ["record_report_stop"],
} as const satisfies Record<string, readonly string[]>;

export type ServiceJob = keyof typeof SERVICE_JOBS;
export type ServiceAction<J extends ServiceJob> = (typeof SERVICE_JOBS)[J][number];
export type ServiceActor = `service:${ServiceJob}`;

/** Thrown when a job tries an action that isn't on its list. A bug in our code, never a user's doing. */
export class ServiceScopeError extends Error {
  constructor(job: string, action: string) {
    super(`The ${job} job may not do "${action}".`);
  }
}

export type ServiceIdentity<J extends ServiceJob> = {
  job: J;
  /** What the log says did this: "service:<job>". */
  actor: `service:${J}`;
  /** The person whose work or subscription this is about, for the log only. Never an authority. */
  startedBy: string;
  /** Throws ServiceScopeError unless the action is on this job's list. Call it right before the write. */
  allow(action: ServiceAction<J>): void;
};

/** The identity alone, for a job that needs no database context of its own. */
export function serviceIdentity<J extends ServiceJob>(job: J, envelope: Pick<TenantEnvelope, "userId">): ServiceIdentity<J> {
  const allowed: readonly string[] = SERVICE_JOBS[job];
  return {
    job,
    actor: `service:${job}`,
    startedBy: envelope.userId,
    allow(action) {
      if (!allowed.includes(action)) throw new ServiceScopeError(job, action);
    },
  };
}

export type ServiceWork<J extends ServiceJob> = ServiceIdentity<J> & {
  /**
   * The context to pass to forTenant, so the job's writes go to the company's own database under row-level
   * security. Its userId is the service identity and its role is the lowest one: neither is an authority.
   */
  company: TenantContext;
};

/**
 * The service identity plus the company's database context. Unlike resolveForWork it reads no membership:
 * the job acts for no person. A company that is gone or misconfigured is still refused.
 */
export async function serviceWork<J extends ServiceJob>(
  env: ResolveEnv,
  envelope: TenantEnvelope,
  job: J,
): Promise<ServiceWork<J> | { refused: "not_onboarded" | "misconfigured" }> {
  const placement = await placementOf(env, envelope.orgId);
  if ("refused" in placement) return placement as { refused: "not_onboarded" | "misconfigured" };

  const identity = serviceIdentity(job, envelope);
  const company = TenantContextSchema.parse({
    orgId: envelope.orgId,
    userId: identity.actor,
    role: "member",
    ...placement,
    requestId: envelope.requestId,
  });
  return { ...identity, company };
}
