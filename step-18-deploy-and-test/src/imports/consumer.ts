import { type DbEnv, errorCode, forTenant } from "../db/client";
import { type PublishEnv, publishEvents, recordTargetReached } from "../events/emit";
import type { Role } from "../tenant/context";
import { type ResolveEnv, currentRole, resolveForWork } from "../tenant/resolve";
import { serviceIdentity, serviceWork } from "../tenant/service";
import { importRows } from "./rows";
import { isDeadLetterQueue, type ImportMessage, ImportMessageSchema } from "./schema";
import { findImport, finishedRows, lockImport, recordRows, stopImport } from "./store";
import { originAttributes, withSpan, safeConsole } from "../observability";

/**
 * The consumer of the order-imports queue and of its dead-letter queue.
 *
 * Which errors retry a message, and which don't:
 *
 *   RETRY (msg.retry): anything thrown. In practice that is the database or
 *   D1 being unreachable, asleep or slow, or a dropped connection. Trying
 *   again later can succeed, and is safe because of the ledger (below). If it
 *   keeps failing, the queue moves the message to the dead-letter queue after
 *   its last retry, and that consumer marks its rows failed.
 *
 *   NO RETRY (msg.ack): everything that would fail the same way every time.
 *     - a body that isn't a valid import message: dropped and logged,
 *     - an import this company doesn't have, or one started by someone else:
 *       nothing is written anywhere,
 *     - the user who started it is no longer an admin of the company: the
 *       import is marked refused with the reason, and nothing more is written,
 *     - a bad row (unknown product, bad date...): recorded as failed with a
 *       reason, while the good rows of the message are imported.
 *
 * Why a retry never duplicates an order: each row's outcome goes in
 * import_rows, whose primary key is (org_id, import_id, row_no), in the SAME
 * transaction as the row's order. Either both are committed or neither. A
 * message delivered again finds its rows in the ledger and skips them.
 */

export type ConsumerEnv = DbEnv & ResolveEnv & PublishEnv;

/** What the consumer needs from a queue message. The real Message has more. */
export type QueueMessage = { body: unknown; ack(): void; retry(options?: { delaySeconds?: number }): void };
export type QueueBatch = { queue: string; messages: readonly QueueMessage[] };

type Outcome =
  | "imported"
  | "already_done"
  | "refused"
  | "import_stopped"
  | "not_this_company"
  | "company_unavailable"
  | "invalid_message"
  | "marked_failed"
  | "retry";

const ROLES_THAT_MAY_IMPORT = ["admin"];
const DEAD_LETTER_REASON = "This row could not be imported after several tries. Import it again in a new file.";

/** The Worker's queue() handler: both queues come here, told apart by name. */
export async function handleImportBatch(batch: QueueBatch, env: ConsumerEnv): Promise<void> {
  const handle = isDeadLetterQueue(batch.queue) ? handleDeadLetter : handleMessage;
  // One at a time, in order: each message is its own transaction, and one
  // connection at a time is gentle on the database.
  for (const message of batch.messages) {
    const parsed = ImportMessageSchema.safeParse(message.body);
    let outcome: Outcome = "retry";
    let counts: { done: number; failed: number } | undefined;
    try {
      if (!parsed.success) {
        outcome = "invalid_message";
      } else {
        const data = parsed.data;
        ({ outcome, counts } = await withSpan("queue.import", originAttributes(data.tenant.requestId, data.trace), () => handle(data, env)));
      }
      message.ack();
    } catch (error) {
      // Only the code: an error's message can quote a company's rows.
      safeConsole.error(JSON.stringify({ event: "import_message_error", queue: batch.queue, code: errorCode(error) }));
      message.retry();
    } finally {
      // One line per message: who and what happened, never the rows.
      safeConsole.log(
        JSON.stringify({
          event: "import_message",
          queue: batch.queue,
          outcome,
          ...(parsed.success
            ? { ...whoActed(batch.queue, parsed.data), importId: parsed.data.importId, rows: parsed.data.rows.length, ...counts }
            : {}),
        }),
      );
    }
  }
}

type Handled = { outcome: Outcome; counts?: { done: number; failed: number }; eventIds?: string[] };

/**
 * The log fields that say who did the work (SECURITY.md R11). Work for a person is logged as that person;
 * the dead-letter consumer acts for no one, so it is logged as its own service identity and the person who
 * started the import is only named as `startedBy`.
 */
function whoActed(queue: string, message: ImportMessage): Record<string, string> {
  const { orgId, userId, requestId } = message.tenant;
  if (isDeadLetterQueue(queue)) return { orgId, requestId, actor: serviceIdentity("import-dlq", message.tenant).actor, startedBy: userId };
  return { orgId, userId, requestId, actor: `user:${userId}` };
}

async function handleMessage(message: ImportMessage, env: ConsumerEnv): Promise<Handled> {
  // The starter's membership and role, read from D1 now, right before the
  // write: they may have been removed or demoted since they started the import.
  const work = await resolveForWork(env, message.tenant);
  if ("refused" in work) return { outcome: "company_unavailable" };
  const { orgId, userId } = message.tenant;

  const handled = await forTenant(env, work.company, async (db): Promise<Handled> => {
    // The import must be this company's (row-level security shows no other)
    // and started by the user the envelope names. If not, write nothing at
    // all: not even a refusal, which would let a forged message stop someone
    // else's import.
    const found = await findImport(db, orgId, message.importId);
    if (!found || found.createdBy !== userId) return { outcome: "not_this_company" };
    if (found.status !== "queued") return { outcome: "import_stopped" };

    const refusal = whyRefused(work.role);
    if (refusal) {
      await stopImport(db, orgId, message.importId, "refused", refusal);
      return { outcome: "refused" };
    }

    await lockImport(db, orgId, message.importId);
    const finished = await finishedRows(db, orgId, message.importId, message.rows.map((r) => r.rowNo));
    const fresh = message.rows.filter((r) => !finished.has(r.rowNo));
    if (fresh.length === 0) return { outcome: "already_done" };

    // The read above came before this connection was opened and before the lock was won, either of which can
    // take seconds (a sleeping database, another message of the same import). Read membership and role again
    // right before the write, so someone removed or demoted in that time writes nothing.
    const stillAllowed = whyRefused(await currentRole(env.AUTH_DB, userId, orgId));
    if (stillAllowed) {
      await stopImport(db, orgId, message.importId, "refused", stillAllowed);
      return { outcome: "refused" };
    }

    const outcomes = await importRows(db, orgId, fresh, new Date().toISOString().slice(0, 10));
    await recordRows(db, orgId, message.importId, outcomes);
    const done = new Set(outcomes.filter((o) => o.status === "done").map((o) => o.rowNo));
    // Step 15: imported orders can reach the month's target, but send no
    // order.created, or one file could send hundreds of messages. Recorded in
    // this transaction, like the orders.
    const dates = fresh.filter((r) => done.has(r.rowNo)).map((r) => r.orderDate);
    const eventIds = await recordTargetReached(db, message.tenant, dates, new Date());
    return { outcome: "imported", counts: { done: done.size, failed: outcomes.length - done.size }, eventIds };
  });
  // After the commit. It never throws, so it can't cause a retry of an import that is already saved.
  await publishEvents(env, message.tenant, handled.eventIds ?? []);
  return handled;
}

/** Why the import must stop, in words for the import's status, or null if it may go on. `role` is the starter's current one. */
function whyRefused(role: Role | null): string | null {
  if (role === null) {
    return "Stopped: the user who started this import is no longer a member of the company. Rows already imported stay; the rest were not imported. An admin can import them again.";
  }
  if (!ROLES_THAT_MAY_IMPORT.includes(role)) {
    return "Stopped: the user who started this import is no longer an admin of the company. Rows already imported stay; the rest were not imported. An admin can import them again.";
  }
  return null;
}

/**
 * The dead-letter queue's consumer. A message here ran out of retries, so its
 * rows will never be imported: mark them failed, so the import finishes
 * instead of waiting for ever. Rows that did get an outcome keep it.
 *
 * It acts for no person, so it runs as its own service identity,
 * `service:import-dlq` (src/tenant/service.ts), not as the person who started
 * the import: that person may be gone, and the log must not say they did this.
 * Its only permitted action is marking rows failed. It never writes an order.
 * It records a failure only for an import this company really has and that is
 * still waiting: one that was refused or has already stopped is left as it is.
 */
async function handleDeadLetter(message: ImportMessage, env: ConsumerEnv): Promise<Handled> {
  const service = await serviceWork(env, message.tenant, "import-dlq");
  if ("refused" in service) return { outcome: "company_unavailable" };
  const { orgId, userId } = message.tenant;

  return forTenant(env, service.company, async (db): Promise<Handled> => {
    const found = await findImport(db, orgId, message.importId);
    if (!found || found.createdBy !== userId) return { outcome: "not_this_company" };
    if (found.status !== "queued") return { outcome: "import_stopped" };

    await lockImport(db, orgId, message.importId);
    service.allow("mark_import_rows_failed");
    await recordRows(
      db,
      orgId,
      message.importId,
      message.rows.map((r) => ({ rowNo: r.rowNo, orderNo: r.orderNo, status: "failed" as const, reason: DEAD_LETTER_REASON })),
    );
    return { outcome: "marked_failed" };
  });
}
