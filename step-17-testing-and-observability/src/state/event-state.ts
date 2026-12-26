import { errorCode } from "../db/client";
import { MAX_OPEN_STREAMS, MAX_SUBSCRIPTIONS } from "../events/messages";
import { type StoredEvent, type SweepQueueMessage, eventMatches, toOccurrence } from "../events/schema";
import type { DeliveryError } from "../events/webhook";
import { safeConsole } from "../observability";

/**
 * The events half of UserState (step 15): one person's webhook subscriptions,
 * what was sent to each, and the recent events their live connections can
 * catch up from. A plain class over the object's own storage, so user-state.ts
 * stays readable. Nothing here talks to Neon.
 *
 * Every method does its storage work without an await in the middle, so each
 * one is a single uninterrupted step.
 */

const DAY_MS = 24 * 60 * 60_000;
/** A subscription lives this long at most; the app renews it before then. */
export const MAX_TTL_MS = DAY_MS;
export const MIN_TTL_MS = 5 * 60_000;
/** Delivery records, catch-up events and checked addresses are kept this long. */
export const EVENT_TTL_MS = DAY_MS;
/** After an app changes its secret, messages carry both signatures for this long. */
const SECRET_OVERLAP_MS = 10 * 60_000;
/** A stream lives 5 minutes (stream.ts), so a connection older than this is one whose app vanished. */
const DEAD_STREAM_MS = 6 * 60_000;
/** An event saved by a transaction that began just before the subscription still counts as "from now". */
const START_SLACK_MS = 5_000;

/** final: the app declared the Events extension. draft: it didn't, so it gets the shapes ChatGPT's docs describe. */
export type Profile = "final" | "draft";

export type SubscriptionInput = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  url: string;
  secret: string;
  profile: Profile;
  ttlMs: number;
};

export type DeliveryStatus = { active: boolean; lastDeliveryAt: string | null; lastError: DeliveryError | null; failedSince?: string };

export type AttemptOutcome = { ok: true } | { ok: false; error: DeliveryError | null; final: boolean };

/** Who this object belongs to. Saved from the verified tenant, so the alarm can name its company on the queue. */
export type Owner = { orgId: string; userId: string };

export type WebhookTarget = { subscriptionId: string; url: string; secrets: string[]; profile: Profile };

export type StreamRequest = { name: string; args: Record<string, unknown>; cursor: string | null; maxAgeMs: number | null };

type SubRow = {
  id: string;
  name: string;
  args: string;
  url: string;
  secret: string;
  old_secret: string | null;
  old_secret_until: number;
  profile: Profile;
  created_at: number;
  expires_at: number;
  last_delivery_at: number | null;
  last_error: DeliveryError | null;
  failed_since: number | null;
};

/** What a live connection carries with it while the object sleeps. */
type Attachment = { name: string; args: Record<string, unknown>; openedAt: number };

/** What the object sends down a live connection's socket. stream.ts turns it into the app's notifications. */
export type StreamMessage =
  | { type: "active"; cursor: string; truncated: boolean }
  | { type: "event"; cursor: string; event: ReturnType<typeof toOccurrence> }
  | { type: "terminated" };

export class EventState {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly queue: Pick<Queue, "send">,
  ) {}

  private get sql() {
    return this.ctx.storage.sql;
  }

  createTables(): void {
    this.sql.exec(`
      -- Webhook subscriptions. The secret stays here: it is never logged, returned to an app or queued.
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        args TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        old_secret TEXT,
        old_secret_until INTEGER NOT NULL DEFAULT 0,
        profile TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_delivery_at INTEGER,
        last_error TEXT,
        failed_since INTEGER
      );
      -- One row per event per subscription: the record that stops a second send.
      CREATE TABLE IF NOT EXISTS deliveries (
        subscription_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'done', 'failed')),
        at INTEGER NOT NULL,
        PRIMARY KEY (subscription_id, event_id)
      );
      -- Addresses that answered the challenge.
      CREATE TABLE IF NOT EXISTS checked_urls (url TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- The company's recent events, in the order they reached this object, for reconnecting streams.
      CREATE TABLE IF NOT EXISTS replay (
        pos INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        event TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      -- Single values: owner, sweep_at, push_until (events are kept for streams until then), head and floor (stream positions).
      CREATE TABLE IF NOT EXISTS event_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  private meta(key: string): string | null {
    return this.sql.exec<{ value: string }>("SELECT value FROM event_meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  private metaNumber(key: string): number {
    return Number(this.meta(key) ?? 0);
  }

  private setMeta(key: string, value: string | number): void {
    this.sql.exec("INSERT INTO event_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(value));
  }

  private subscriptionCount(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM subscriptions").one().n;
  }

  private setOwner(owner: Owner): void {
    this.setMeta("owner", JSON.stringify(owner));
    if (this.metaNumber("sweep_at") === 0) this.setMeta("sweep_at", Date.now() + DAY_MS);
  }

  // ----------------------------------------------------------- subscriptions

  private dropExpired(now: number): void {
    this.sql.exec("DELETE FROM subscriptions WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM deliveries WHERE subscription_id NOT IN (SELECT id FROM subscriptions)");
  }

  /** Before the address is contacted: is there room, and has it already answered our challenge? */
  beforeSubscribe(id: string, url: string): { room: boolean; checked: boolean } {
    const now = Date.now();
    this.dropExpired(now);
    const exists = this.sql.exec("SELECT 1 FROM subscriptions WHERE id = ?", id).toArray().length > 0;
    return {
      room: exists || this.subscriptionCount() < MAX_SUBSCRIPTIONS,
      checked: this.sql.exec("SELECT 1 FROM checked_urls WHERE url = ? AND at > ?", url, now - EVENT_TTL_MS).toArray().length > 0,
    };
  }

  /** Saves a subscription or renews it. The caller has checked the address. Null when there is no room. */
  subscribe(owner: Owner, input: SubscriptionInput): { expiresAt: number; status: DeliveryStatus | null } | null {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.dropExpired(now);
      const old = this.sql.exec<SubRow>("SELECT * FROM subscriptions WHERE id = ?", input.id).toArray()[0];
      // Checked again here: two calls at once could both have seen the last free place.
      if (!old && this.subscriptionCount() >= MAX_SUBSCRIPTIONS) return null;

      const expiresAt = now + input.ttlMs;
      this.setOwner(owner);
      this.sql.exec("INSERT INTO checked_urls (url, at) VALUES (?, ?) ON CONFLICT (url) DO UPDATE SET at = excluded.at", input.url, now);
      if (!old) {
        this.sql.exec(
          "INSERT INTO subscriptions (id, name, args, url, secret, profile, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          input.id,
          input.name,
          JSON.stringify(input.args),
          input.url,
          input.secret,
          input.profile,
          now,
          expiresAt,
        );
        return { expiresAt, status: null };
      }
      const changed = old.secret !== input.secret;
      this.sql.exec(
        "UPDATE subscriptions SET secret = ?, old_secret = ?, old_secret_until = ?, profile = ?, expires_at = ? WHERE id = ?",
        input.secret,
        changed ? old.secret : old.old_secret,
        changed ? now + SECRET_OVERLAP_MS : old.old_secret_until,
        input.profile,
        expiresAt,
        input.id,
      );
      return {
        expiresAt,
        status: {
          active: true,
          lastDeliveryAt: old.last_delivery_at === null ? null : new Date(old.last_delivery_at).toISOString(),
          lastError: old.last_error,
          ...(old.failed_since === null ? {} : { failedSince: new Date(old.failed_since).toISOString() }),
        },
      };
    });
  }

  unsubscribe(id: string): void {
    this.sql.exec("DELETE FROM subscriptions WHERE id = ?", id);
    this.sql.exec("DELETE FROM deliveries WHERE subscription_id = ?", id);
  }

  private target(sub: SubRow): WebhookTarget {
    const secrets = sub.old_secret !== null && sub.old_secret_until > Date.now() ? [sub.secret, sub.old_secret] : [sub.secret];
    return { subscriptionId: sub.id, url: sub.url, secrets, profile: sub.profile };
  }

  /**
   * This person is no longer in the company: forget everything about events and
   * close their live connections. Returns the webhook addresses, so the caller
   * can tell those that understand it that updates have ended.
   */
  dropAll(): WebhookTarget[] {
    const targets = this.sql
      .exec<SubRow>("SELECT * FROM subscriptions WHERE expires_at > ?", Date.now())
      .toArray()
      .map((sub) => this.target(sub));
    for (const table of ["subscriptions", "deliveries", "checked_urls", "replay", "event_meta"]) this.sql.exec(`DELETE FROM ${table}`);
    for (const socket of this.ctx.getWebSockets()) {
      this.tell(socket, { type: "terminated" });
      close(socket);
    }
    return targets;
  }

  // --------------------------------------------------------------- delivering

  /**
   * Asks this person's object what it wants of an event. Webhook sends are
   * written down as pending first; a repeated queue message gets back only the
   * ones not finished yet. Nothing is sent from here.
   */
  wants(event: StoredEvent): { push: boolean; webhooks: string[] } {
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      this.dropExpired(now);
      const webhooks: string[] = [];
      for (const sub of this.sql.exec<SubRow>("SELECT * FROM subscriptions").toArray()) {
        if (!eventMatches(sub.name, JSON.parse(sub.args), event)) continue;
        // "From now" means from when they subscribed, not an older event that was published late.
        if (Date.parse(event.timestamp) < sub.created_at - START_SLACK_MS) continue;
        this.sql.exec(
          `INSERT INTO deliveries (subscription_id, event_id, message_id, body, status, at) VALUES (?, ?, ?, ?, 'pending', ?)
           ON CONFLICT (subscription_id, event_id) DO NOTHING`,
          sub.id,
          event.eventId,
          // The final spec wants a random message ID. ChatGPT's docs want the event's own ID.
          sub.profile === "final" ? `msg_${crypto.randomUUID().replaceAll("-", "")}` : event.eventId,
          JSON.stringify({ ...toOccurrence(event), cursor: null }),
          now,
        );
        const { status } = this.sql
          .exec<{ status: string }>("SELECT status FROM deliveries WHERE subscription_id = ? AND event_id = ?", sub.id, event.eventId)
          .one();
        if (status === "pending") webhooks.push(sub.id);
      }
      return { push: this.metaNumber("push_until") > now, webhooks };
    });
  }

  /** What to send for one delivery, or null if it was already done, has failed, or its subscription is gone. */
  pendingDelivery(subscriptionId: string, eventId: string): { target: WebhookTarget; messageId: string; body: string } | null {
    this.dropExpired(Date.now());
    const sub = this.sql.exec<SubRow>("SELECT * FROM subscriptions WHERE id = ?", subscriptionId).toArray()[0];
    const delivery = this.sql
      .exec<{ message_id: string; body: string }>(
        "SELECT message_id, body FROM deliveries WHERE subscription_id = ? AND event_id = ? AND status = 'pending'",
        subscriptionId,
        eventId,
      )
      .toArray()[0];
    return sub && delivery ? { target: this.target(sub), messageId: delivery.message_id, body: delivery.body } : null;
  }

  /** Writes down how an attempt went. Not final: it stays pending for the next try. A null error keeps the last one. */
  recordAttempt(subscriptionId: string, eventId: string, outcome: AttemptOutcome): void {
    const now = Date.now();
    if (outcome.ok || outcome.final) {
      this.sql.exec(
        "UPDATE deliveries SET status = ? WHERE subscription_id = ? AND event_id = ? AND status = 'pending'",
        outcome.ok ? "done" : "failed",
        subscriptionId,
        eventId,
      );
    }
    if (outcome.ok) {
      this.sql.exec("UPDATE subscriptions SET last_delivery_at = ?, last_error = NULL, failed_since = NULL WHERE id = ?", now, subscriptionId);
    } else {
      this.sql.exec(
        "UPDATE subscriptions SET last_error = coalesce(?, last_error), failed_since = coalesce(failed_since, ?) WHERE id = ?",
        outcome.error,
        now,
        subscriptionId,
      );
    }
  }

  // ------------------------------------------------------------ live streams

  /**
   * Opens a live connection's socket and sends what it missed. The socket
   * hibernates: the object can sleep, at no cost, until the next event. Null
   * when this person already has the most connections allowed.
   *
   * A cursor is "s1.<pos>", a place in this object's own list. Events are kept
   * in arrival order, so one that was retried and arrives late still comes
   * after the cursor.
   */
  openStream(owner: Owner, want: StreamRequest): WebSocket | null {
    const now = Date.now();
    let open = 0;
    for (const socket of this.ctx.getWebSockets()) {
      const { openedAt } = socket.deserializeAttachment() as Attachment;
      if (now - openedAt > DEAD_STREAM_MS) close(socket);
      else if (socket.readyState === WebSocket.OPEN) open++;
    }
    if (open >= MAX_OPEN_STREAMS) return null;

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ name: want.name, args: want.args, openedAt: now } satisfies Attachment);

    this.expireReplay(now);
    this.setOwner(owner);
    this.setMeta("push_until", now + EVENT_TTL_MS);

    const head = this.metaNumber("head");
    const floor = this.metaNumber("floor");
    let from = head;
    let truncated = false;
    if (want.cursor !== null) {
      const pos = Number(/^s1\.(\d{1,15})$/.exec(want.cursor)?.[1] ?? NaN);
      if (pos <= head && pos >= floor) {
        from = pos;
      } else {
        // Older than what we kept: start at the oldest. A cursor we can't place (from poll, say): start from now.
        from = pos < floor ? floor : head;
        truncated = true;
      }
    }
    const since = want.cursor !== null && want.maxAgeMs !== null ? now - want.maxAgeMs : 0;
    const missed = this.sql
      .exec<{ pos: number; event: string }>("SELECT pos, event FROM replay WHERE pos > ? ORDER BY pos", from)
      .toArray()
      .map((row) => ({ pos: row.pos, event: JSON.parse(row.event) as StoredEvent }));
    const recent = missed.filter((m) => Date.parse(m.event.timestamp) >= since);
    if (recent.length < missed.length) truncated = true;

    this.tell(server, { type: "active", cursor: `s1.${from}`, truncated });
    for (const { pos, event } of recent) {
      if (eventMatches(want.name, want.args, event)) this.tell(server, { type: "event", cursor: `s1.${pos}`, event: toOccurrence(event) });
    }
    return client;
  }

  /**
   * Keeps an event for catching up and sends it to the open connections that
   * want it. It is kept even after it is sent, because a connection whose app
   * has vanished looks open for a while: the app gets it when it reconnects.
   * A repeated queue message finds it here and sends nothing.
   */
  push(event: StoredEvent): void {
    const now = Date.now();
    if (this.metaNumber("push_until") <= now) return;
    if (this.sql.exec("SELECT 1 FROM replay WHERE event_id = ?", event.eventId).toArray().length > 0) return;
    const pos = this.metaNumber("head") + 1;
    this.setMeta("head", pos);
    this.sql.exec("INSERT INTO replay (pos, event_id, event, at) VALUES (?, ?, ?, ?)", pos, event.eventId, JSON.stringify(event), now);
    for (const socket of this.ctx.getWebSockets()) {
      const { name, args } = socket.deserializeAttachment() as Attachment;
      if (eventMatches(name, args, event)) this.tell(socket, { type: "event", cursor: `s1.${pos}`, event: toOccurrence(event) });
    }
  }

  private tell(socket: WebSocket, message: StreamMessage): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The connection has gone. The app catches up from `replay`.
    }
  }

  private expireReplay(now: number): void {
    const until = this.metaNumber("push_until");
    if (until !== 0 && until <= now) {
      // Nobody has connected for a day, so events stopped being kept. Leave a
      // hole in the numbering, so an old cursor is told it may have missed some.
      const head = this.metaNumber("head") + 1;
      this.sql.exec("DELETE FROM replay");
      this.setMeta("head", head);
      this.setMeta("floor", head);
      this.setMeta("push_until", 0);
      return;
    }
    const gone = this.sql.exec<{ pos: number | null }>("SELECT max(pos) AS pos FROM replay WHERE at <= ?", now - EVENT_TTL_MS).one().pos;
    if (gone !== null) {
      this.sql.exec("DELETE FROM replay WHERE pos <= ?", gone);
      this.setMeta("floor", gone);
    }
  }

  // ------------------------------------------------------------ housekeeping

  /** The events part of the object's alarm. Safe to run twice. */
  async onAlarm(now: number): Promise<void> {
    this.dropExpired(now);
    this.expireReplay(now);
    this.sql.exec("DELETE FROM deliveries WHERE at <= ?", now - EVENT_TTL_MS);
    this.sql.exec("DELETE FROM checked_urls WHERE at <= ?", now - EVENT_TTL_MS);

    const sweepAt = this.metaNumber("sweep_at");
    const owner = this.meta("owner");
    if (sweepAt === 0 || owner === null) return;
    if (this.subscriptionCount() === 0 && this.metaNumber("push_until") === 0) {
      // Not following anything any more, so this object asks for no more sweeps.
      this.setMeta("sweep_at", 0);
      return;
    }
    if (now < sweepAt) return;
    this.setMeta("sweep_at", now + DAY_MS);
    try {
      const tenant = { ...(JSON.parse(owner) as Owner), requestId: crypto.randomUUID() };
      await this.queue.send({ v: 1, kind: "sweep", tenant } satisfies SweepQueueMessage);
    } catch (error) {
      safeConsole.error(JSON.stringify({ event: "event_sweep_failed", code: errorCode(error) }));
      this.setMeta("sweep_at", now + DAY_MS / 24); // try again in an hour
    }
  }

  /** When something here next needs the alarm. */
  alarmTimes(): number[] {
    const soonest = (query: string) => this.sql.exec<{ at: number | null }>(query).one().at;
    const times: number[] = [];
    const add = (at: number | null, plus = 0) => {
      if (at !== null && at !== 0) times.push(at + plus);
    };
    add(soonest("SELECT min(expires_at) AS at FROM subscriptions"));
    add(soonest("SELECT min(at) AS at FROM deliveries"), EVENT_TTL_MS);
    add(soonest("SELECT min(at) AS at FROM checked_urls"), EVENT_TTL_MS);
    add(soonest("SELECT min(at) AS at FROM replay"), EVENT_TTL_MS);
    add(this.metaNumber("push_until"));
    add(this.metaNumber("sweep_at"));
    return times;
  }
}

function close(socket: WebSocket): void {
  try {
    socket.close(1000);
  } catch {
    // Already closing.
  }
}
