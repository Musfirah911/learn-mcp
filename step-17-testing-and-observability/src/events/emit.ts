import { type Db, errorCode } from "../db/client";
import type { TenantEnvelope } from "../tenant/keys";
import { type EventName, type EventQueueMessage, type EventWork, type OrderCreatedData, orderEventId, parsePayload, targetEventId } from "./schema";
import { insertEvent, lockEvents, monthAgainstTarget } from "./store";
import { currentTrace, withSpan, safeConsole } from "../observability";

/**
 * How an event leaves this server: the transactional outbox.
 *
 *   1. record*() writes the event to public.events in the SAME transaction as
 *      the order that caused it. Rolled back order, no event.
 *   2. publishEvents(), called after the commit, puts the event's ID on the
 *      queue. If that fails the order still stands, the row stays unpublished,
 *      and the consumer queues it again later (consumer.ts).
 *
 * The tool call never waits for a subscriber: it only waits for the queue to
 * take a small message.
 */

/** Both record functions return the IDs of the events they recorded, for publishEvents. */
export async function recordOrderCreated(db: Db, by: TenantEnvelope, data: OrderCreatedData, now: Date): Promise<string[]> {
  return record(db, by, orderEventId(data.order_id), "order.created", data, now);
}

/**
 * Records sales.threshold_reached if orders with these dates brought the
 * current month (UTC) to the company's monthly target.
 *
 * The target is company_playbook.monthly_revenue_target, which an admin sets
 * with update_company_playbook. No target, or 0, means no event. A target is
 * announced once a month: again only for a higher one. The record of that is
 * the event row itself, so it commits or rolls back with the order.
 */
export async function recordTargetReached(db: Db, by: TenantEnvelope, orderDates: string[], now: Date): Promise<string[]> {
  const month = now.toISOString().slice(0, 7);
  // An order dated in another month can't move this one, and old months aren't news.
  if (!orderDates.some((date) => date.startsWith(month))) return [];

  await lockEvents(db, by.orgId);
  const { total, target, announced } = await monthAgainstTarget(db, by.orgId, month);
  if (!target || total < target || (announced !== null && target <= announced)) return [];
  return record(db, by, targetEventId(month, Math.round(target * 100)), "sales.threshold_reached", { month, total, threshold: target }, now);
}

async function record(db: Db, by: TenantEnvelope, eventId: string, name: EventName, data: object, now: Date): Promise<string[]> {
  // The same schema events/list advertises. A payload that doesn't fit is our
  // bug; throwing here would cost the user their order, so it is logged instead.
  const parsed = parsePayload(name, data);
  if (!parsed.success) {
    safeConsole.error(JSON.stringify({ event: "event_payload_invalid", name, orgId: by.orgId, requestId: by.requestId }));
    return [];
  }
  await lockEvents(db, by.orgId);
  const added = await insertEvent(db, by, { eventId, name, data: parsed.data as Record<string, unknown>, occurredAt: now });
  return added ? [eventId] : [];
}

/** The queue, as far as this needs it. Written out because the widgets' typecheck reaches this file without the Workers types. */
export type PublishEnv = { ORDER_IMPORTS: { sendBatch(messages: { body: EventWork }[]): Promise<unknown> } };

/** Puts recorded events on the queue. Call it only after the commit. Never throws. */
export async function publishEvents(env: PublishEnv, by: TenantEnvelope, eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  try {
    const trace = currentTrace();
    await withSpan("queue.send", { "request.id": by.requestId, "queue.messages": eventIds.length }, () =>
      env.ORDER_IMPORTS.sendBatch(
        eventIds.map((eventId) => ({ body: { v: 1, kind: "event", tenant: by, eventId, ...trace } satisfies EventQueueMessage })),
      ),
    );
  } catch (error) {
    safeConsole.error(
      JSON.stringify({ event: "event_publish_failed", orgId: by.orgId, requestId: by.requestId, events: eventIds.length, code: errorCode(error) }),
    );
  }
}
