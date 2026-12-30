import { type DbEnv, errorCode, forTenant } from "../db/client";
import { isDeadLetterQueue } from "../imports/schema";
import { userStateFor } from "../state/stub";
import { type ResolveEnv, currentMembers, currentRole, resolveForWork } from "../tenant/resolve";
import { ServiceScopeError, type ServiceWork, serviceIdentity, serviceWork } from "../tenant/service";
import { type PublishEnv, publishEvents } from "./emit";
import { EVENT_MESSAGES, eventError } from "./messages";
import { type DeliveryQueueMessage, type EventQueueMessage, type EventWork, EventWorkSchema, type SweepQueueMessage } from "./schema";
import { deleteOldEvents, findEvent, markPublished, unpublishedEvents } from "./store";
import { postSigned, sendTerminated } from "./webhook";
import { originAttributes, withSpan, safeConsole } from "../observability";

/**
 * The events half of the queue consumer. Events share the order-imports queue
 * and its dead-letter queue (no new Cloudflare resource), and are told apart
 * by `kind`:
 *
 *   event     one recorded event: find who follows it. Live connections get it
 *             here; each webhook becomes a `delivery` message of its own, so
 *             one slow address never holds up another.
 *   delivery  one signed POST to one address, retried after 30 seconds, 2 and
 *             8 minutes, then marked failed by the dead-letter queue.
 *   sweep     once a day per subscriber: old rows out, lost events back in.
 *
 * Membership is read from D1 right before every push and every POST. Someone
 * who has left gets nothing, and all their subscriptions are dropped.
 *
 * Nothing is delivered twice by a repeated message: the outbox row says the
 * event is done, and each subscriber's UserState remembers what it was sent.
 */

export type EventConsumerEnv = DbEnv & ResolveEnv & PublishEnv;

/** What the consumer needs from a queue message. `attempts` starts at 1. */
export type EventMessage = { body: unknown; attempts: number; ack(): void; retry(options?: { delaySeconds?: number }): void };

/** The wait before the second, third and fourth try of a delivery. */
const RETRY_DELAYS = [30, 120, 480];
/**
 * The most members one event is offered to. The free plan allows 1,000 calls to
 * our own services per invocation, an invocation may hold two messages, and a
 * member can need three calls.
 */
const MAX_MEMBERS = 150;
/** Lost events put back on the queue at a time. */
const REQUEUE_LIMIT = 5;
/** The most messages one sendBatch takes. */
const SEND_BATCH = 100;

/** Event messages carry a `kind`; import messages never do. */
export function isEventWork(body: unknown): boolean {
  return typeof body === "object" && body !== null && "kind" in body;
}

type Handled = { outcome: string; retryAfter?: number };

/** Handles one message and acks or retries it. Never throws. */
export async function handleEventMessage(message: EventMessage, queue: string, env: EventConsumerEnv): Promise<void> {
  const parsed = EventWorkSchema.safeParse(message.body);
  let outcome = "retry";
  try {
    if (!parsed.success) {
      outcome = "invalid_message";
      message.ack();
      return;
    }
    const data = parsed.data;
    const handled = await withSpan(`queue.${data.kind}`, originAttributes(data.tenant.requestId, data.trace), () =>
      isDeadLetterQueue(queue) ? giveUp(data) : work(data, message.attempts, env),
    );
    outcome = handled.outcome;
    if (handled.retryAfter === undefined) message.ack();
    else message.retry({ delaySeconds: handled.retryAfter });
  } catch (error) {
    // Only the code: an error's message can quote a company's rows.
    safeConsole.error(JSON.stringify({ event: "event_message_error", queue, code: errorCode(error) }));
    message.retry();
  } finally {
    // Who and what happened. Never the payload, the address or the secret.
    safeConsole.log(
      JSON.stringify({
        event: "event_message",
        queue,
        outcome,
        ...(parsed.success
          ? { kind: parsed.data.kind, ...whoActed(queue, parsed.data), ...("eventId" in parsed.data ? { eventId: parsed.data.eventId } : {}) }
          : {}),
      }),
    );
  }
}

/**
 * The log fields that say who did the work (SECURITY.md R11). A delivery is done for the member who
 * subscribed, so it is logged as them. The fan-out, the daily sweep and the dead-letter queue act for
 * no one, so each is logged as its own service identity, with the person only named as `startedBy`.
 */
function whoActed(queue: string, message: EventWork): Record<string, string> {
  const { orgId, userId, requestId } = message.tenant;
  const job = isDeadLetterQueue(queue) ? "event-dlq" : message.kind === "event" ? "event-fanout" : message.kind === "sweep" ? "event-sweep" : null;
  if (job === null) return { orgId, userId, requestId, actor: `user:${userId}` };
  return { orgId, requestId, actor: serviceIdentity(job, message.tenant).actor, startedBy: userId };
}

function work(message: EventWork, attempts: number, env: EventConsumerEnv): Promise<Handled> {
  switch (message.kind) {
    case "event":
      return fanOut(message, env);
    case "delivery":
      return deliver(message, attempts, env);
    case "sweep":
      return sweep(message, env);
  }
}

// ---------------------------------------------------------------- one event

async function fanOut(message: EventQueueMessage, env: EventConsumerEnv): Promise<Handled> {
  // Whether the person who saved the order is still a member doesn't matter here: the order stands, and the
  // event is for the people below. So this runs as its own service identity, not as that person.
  const service = await serviceWork(env, message.tenant, "event-fanout");
  if ("refused" in service) return { outcome: "company_unavailable" };
  const { orgId, requestId } = message.tenant;

  // Read again under row-level security, so a message can only ever deliver its own company's event.
  const found = await forTenant(env, service.company, (db) => findEvent(db, orgId, message.eventId));
  if (!found) return { outcome: "not_found" };
  if (found.published) return { outcome: "already_done" };

  // Only the company's members right now are ever asked.
  const members = await currentMembers(env.AUTH_DB, orgId, MAX_MEMBERS + 1);
  if (members.length > MAX_MEMBERS) {
    safeConsole.error(JSON.stringify({ event: "event_members_over_limit", orgId, requestId, limit: MAX_MEMBERS }));
  }
  const deliveries: DeliveryQueueMessage[] = [];
  for (const userId of members.slice(0, MAX_MEMBERS)) {
    // The list above may be seconds old in a big company: look again at this one person, before anything is
    // offered to them (not after learning what they follow). Still three calls at most for each member.
    if ((await currentRole(env.AUTH_DB, userId, orgId)) === null) {
      service.allow("drop_departed_subscribers");
      await dropSubscriber(orgId, userId);
      continue;
    }
    const state = userStateFor({ orgId, userId });
    const wants = await state.wantsEvent(found.event);
    if (wants.push) {
      service.allow("publish_event");
      await state.pushEvent(found.event);
    }
    for (const subscriptionId of wants.webhooks) {
      deliveries.push({ v: 1, kind: "delivery", tenant: { orgId, userId, requestId }, eventId: message.eventId, subscriptionId, trace: message.trace });
    }
  }
  for (let i = 0; i < deliveries.length; i += SEND_BATCH) {
    service.allow("publish_event");
    await withSpan("queue.send", { "request.id": requestId }, () =>
      env.ORDER_IMPORTS.sendBatch(deliveries.slice(i, i + SEND_BATCH).map((body) => ({ body }))),
    );
  }

  // Only now is it done. A crash before this line repeats the steps above, and the records in UserState catch the repeats.
  await tidy(env, service, message.tenant, message.eventId);
  return { outcome: "published" };
}

/**
 * Marks the event published (the fan-out only), deletes old rows, and puts lost events back on the queue.
 * Each action is checked against the calling job's list first (src/tenant/service.ts).
 */
async function tidy(
  env: EventConsumerEnv,
  service: ServiceWork<"event-fanout"> | ServiceWork<"event-sweep">,
  by: EventQueueMessage["tenant"],
  publishedId?: string,
): Promise<void> {
  const now = new Date();
  const lost = await forTenant(env, service.company, async (db) => {
    if (publishedId) {
      // Only the fan-out marks an event published: the sweep has no such action, and this throws for it.
      if (service.job !== "event-fanout") throw new ServiceScopeError(service.job, "mark_event_published");
      service.allow("mark_event_published");
      await markPublished(db, by.orgId, publishedId);
    }
    service.allow("delete_old_events");
    await deleteOldEvents(db, by.orgId, now);
    service.allow("requeue_lost_events");
    return unpublishedEvents(db, by.orgId, now, REQUEUE_LIMIT);
  });
  await publishEvents(env, by, lost);
}

// ------------------------------------------------------------- one delivery

async function deliver(message: DeliveryQueueMessage, attempts: number, env: EventConsumerEnv): Promise<Handled> {
  const { orgId, userId } = message.tenant;
  // Right before the send, and from D1 only: a retry must not wake Neon.
  if ((await currentRole(env.AUTH_DB, userId, orgId)) === null) {
    await dropSubscriber(orgId, userId);
    return { outcome: "no_longer_a_member" };
  }

  const state = userStateFor({ orgId, userId });
  const pending = await state.pendingDelivery(message.subscriptionId, message.eventId);
  if (!pending) return { outcome: "nothing_to_send" };

  // The check above came before the state lookup and before the address is resolved and the body signed. Ask
  // again as the last step before the request leaves (SECURITY.md R11): someone who left in that time gets nothing.
  const sent = await postSigned(pending.target, pending.messageId, JSON.parse(pending.body), async () => (await currentRole(env.AUTH_DB, userId, orgId)) !== null);
  if (!sent.ok && sent.withheld) {
    await dropSubscriber(orgId, userId);
    return { outcome: "no_longer_a_member" };
  }
  if (sent.ok) {
    await state.recordAttempt(message.subscriptionId, message.eventId, { ok: true });
    return { outcome: "delivered" };
  }
  await state.recordAttempt(message.subscriptionId, message.eventId, { ok: false, error: sent.error, final: !sent.retry });
  if (!sent.retry) return { outcome: `refused ${sent.error}` };
  return { outcome: `retry ${sent.error}`, retryAfter: RETRY_DELAYS[attempts - 1] ?? RETRY_DELAYS.at(-1)! };
}

/** This person has left the company: nothing more is sent, except word that updates ended to apps that understand it. */
export async function dropSubscriber(orgId: string, userId: string): Promise<void> {
  const targets = await userStateFor({ orgId, userId }).dropEventSubscriptions();
  await Promise.all(
    // ChatGPT's docs have no such message, so only apps on the final spec get it.
    targets.filter((target) => target.profile === "final").map((target) => sendTerminated(target, eventError(EVENT_MESSAGES.noLongerMember))),
  );
}

// -------------------------------------------------------- sweep and give up

async function sweep(message: SweepQueueMessage, env: EventConsumerEnv): Promise<Handled> {
  // Whether the subscriber is still a member decides what to do, so it is read, but the tidy itself acts for
  // no one: it runs as `service:event-sweep`, with only the tidying actions.
  const resolved = await resolveForWork(env, message.tenant);
  if (!("refused" in resolved) && resolved.role !== null) {
    const service = await serviceWork(env, message.tenant, "event-sweep");
    if (!("refused" in service)) {
      await tidy(env, service, message.tenant);
      return { outcome: "swept" };
    }
  }
  // A subscriber who has left, or a company that is gone, follows nothing any more.
  serviceIdentity("event-sweep", message.tenant).allow("drop_departed_subscribers");
  await dropSubscriber(message.tenant.orgId, message.tenant.userId);
  return { outcome: "no_longer_a_member" };
}

/**
 * The dead-letter queue: every try failed. A delivery is marked failed, so a
 * renewal tells the app. An event keeps its unpublished row, which a later
 * event or sweep puts back on the queue.
 *
 * It acts for no one, so it runs as `service:event-dlq`, whose only action is recording the failure.
 */
async function giveUp(message: EventWork): Promise<Handled> {
  if (message.kind !== "delivery") return { outcome: "left_for_later" };
  serviceIdentity("event-dlq", message.tenant).allow("record_delivery_failed");
  await userStateFor(message.tenant).recordAttempt(message.subscriptionId, message.eventId, { ok: false, error: null, final: true });
  return { outcome: "marked_failed" };
}
