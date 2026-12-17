import type { Db } from "../db/client";
import type { TenantEnvelope } from "../tenant/keys";
import type { EventName, StoredEvent } from "./schema";

/**
 * Every query on public.events (migration 0016), the outbox and recent-events
 * log. Like the queries in src/sales/, each filters by org_id itself as well
 * as running under row-level security, inside forTenant.
 */

const DAY_MS = 24 * 60 * 60_000;
/** How long an order.created row is kept. A poll cursor older than this may have missed events. */
export const ORDER_RETENTION_MS = 7 * DAY_MS;
/**
 * How long a sales.threshold_reached row is kept. Longer than any month,
 * because the row is also the record that this month's target was already
 * announced: deleting it sooner would announce it again.
 */
export const TARGET_RETENTION_MS = 40 * DAY_MS;
/** An unpublished event this old has lost its queue message, so it is queued again. */
const STALE_AFTER_MS = 15 * 60_000;
/** Rows one clean-up deletes, so it stays a short transaction. The next event or sweep takes the rest. */
const CLEANUP_BATCH = 200;

type Row = { event_id: string; seq: string; name: EventName; data: Record<string, unknown>; occurred_at: Date };
const COLUMNS = `event_id, seq::text AS seq, name, data, occurred_at`;

const toEvent = (row: Row): StoredEvent => ({
  eventId: row.event_id,
  name: row.name,
  seq: Number(row.seq),
  timestamp: row.occurred_at.toISOString(),
  data: row.data,
});

/**
 * One writer of events at a time per company, until the transaction ends.
 * Two things depend on it: `seq` follows commit order, so a poll cursor never
 * passes an event that commits later; and two orders saved at once can't both
 * read the month's total before the other counts.
 */
export async function lockEvents(db: Db, orgId: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('events:' || $1))`, [orgId]);
}

/** Records an event. False if it was already recorded: the same event twice is a no-op. Call lockEvents first. */
export async function insertEvent(
  db: Db,
  by: TenantEnvelope,
  event: { eventId: string; name: EventName; data: Record<string, unknown>; occurredAt: Date },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO public.events (org_id, event_id, name, data, created_by, request_id, occurred_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
     ON CONFLICT (org_id, event_id) DO NOTHING`,
    [by.orgId, event.eventId, event.name, JSON.stringify(event.data), by.userId, by.requestId, event.occurredAt],
  );
  return rowCount === 1;
}

/**
 * The month's sales, the company's monthly target, and the highest target
 * already announced for that month. `month` is YYYY-MM, in UTC.
 */
export async function monthAgainstTarget(
  db: Db,
  orgId: string,
  month: string,
): Promise<{ total: number; target: number | null; announced: number | null }> {
  const { rows } = await db.query<{ total: number; target: number | null; announced: number | null }>(
    `SELECT
       (SELECT coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8
          FROM public.orders o
          JOIN public.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
         WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $2::date + interval '1 month') AS total,
       (SELECT p.monthly_revenue_target::float8 FROM public.company_playbook p WHERE p.org_id = $1) AS target,
       (SELECT max((e.data->>'threshold')::numeric)::float8 FROM public.events e
         WHERE e.org_id = $1 AND e.name = 'sales.threshold_reached' AND e.data->>'month' = $3) AS announced`,
    [orgId, `${month}-01`, month],
  );
  return rows[0]!;
}

/** One event and whether it has been handed out, or null if this company has no such event (or it was cleaned up). */
export async function findEvent(db: Db, orgId: string, eventId: string): Promise<{ event: StoredEvent; published: boolean } | null> {
  const { rows } = await db.query<Row & { published: boolean }>(
    `SELECT ${COLUMNS}, published_at IS NOT NULL AS published FROM public.events WHERE org_id = $1 AND event_id = $2`,
    [orgId, eventId],
  );
  return rows[0] ? { event: toEvent(rows[0]), published: rows[0].published } : null;
}

export async function markPublished(db: Db, orgId: string, eventId: string): Promise<void> {
  await db.query(`UPDATE public.events SET published_at = now() WHERE org_id = $1 AND event_id = $2 AND published_at IS NULL`, [
    orgId,
    eventId,
  ]);
}

/** The company's latest position: where "from now" starts. */
export async function latestSeq(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(`SELECT coalesce(max(seq), 0)::text AS seq FROM public.events WHERE org_id = $1`, [orgId]);
  return Number(rows[0]!.seq);
}

/** The company's events of one name after a position, oldest first. */
export async function eventsAfter(
  db: Db,
  orgId: string,
  query: { name: EventName; afterSeq: number; since: Date; minTotal: number | null; limit: number },
): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM public.events
      WHERE org_id = $1 AND name = $2 AND seq > $3::bigint AND occurred_at >= $4
        AND ($5::numeric IS NULL OR (data->>'total')::numeric >= $5::numeric)
      ORDER BY seq
      LIMIT $6`,
    [orgId, query.name, query.afterSeq, query.since, query.minTotal, query.limit],
  );
  return rows.map(toEvent);
}

/**
 * The company's latest events, newest first, for list_recent_events. The age
 * limits are applied here too, because the clean-up only runs when something
 * else happens, so older rows can still be in the table.
 */
export async function recentEvents(
  db: Db,
  orgId: string,
  query: { name: EventName | null; now: Date; limit: number },
): Promise<StoredEvent[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM public.events
      WHERE org_id = $1 AND ($2::text IS NULL OR name = $2)
        AND occurred_at >= CASE name WHEN 'order.created' THEN $3::timestamptz ELSE $4::timestamptz END
      ORDER BY seq DESC
      LIMIT $5`,
    [
      orgId,
      query.name,
      new Date(query.now.getTime() - ORDER_RETENTION_MS),
      new Date(query.now.getTime() - TARGET_RETENTION_MS),
      query.limit,
    ],
  );
  return rows.map(toEvent);
}

/** Deletes this company's old events, a batch at a time. Returns how many went. */
export async function deleteOldEvents(db: Db, orgId: string, now: Date): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM public.events
      WHERE org_id = $1 AND event_id IN (
        SELECT event_id FROM public.events
         WHERE org_id = $1
           AND ((name = 'order.created' AND occurred_at < $2) OR (name = 'sales.threshold_reached' AND occurred_at < $3))
         LIMIT ${CLEANUP_BATCH})`,
    [orgId, new Date(now.getTime() - ORDER_RETENTION_MS), new Date(now.getTime() - TARGET_RETENTION_MS)],
  );
  return rowCount ?? 0;
}

/** Events recorded a while ago that never reached the consumer, oldest first. */
export async function unpublishedEvents(db: Db, orgId: string, now: Date, limit: number): Promise<string[]> {
  const { rows } = await db.query<{ event_id: string }>(
    `SELECT event_id FROM public.events
      WHERE org_id = $1 AND published_at IS NULL AND occurred_at < $2
      ORDER BY seq LIMIT $3`,
    [orgId, new Date(now.getTime() - STALE_AFTER_MS), limit],
  );
  return rows.map((r) => r.event_id);
}
