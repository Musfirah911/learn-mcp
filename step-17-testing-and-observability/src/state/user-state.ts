import { DurableObject } from "cloudflare:workers";
import * as z from "zod";
import type { StoredEvent } from "../events/schema";
import { type AttemptOutcome, EventState, type Owner, type SubscriptionInput } from "./event-state";

/** The longest a stream may ask to be replayed from: what events/poll keeps (a week). */
const MAX_REPLAY_MS = 7 * 24 * 60 * 60_000;

/** What src/events/stream.ts sends when it opens a live connection (the `open` query parameter). */
const OpenStream = z.object({
  owner: z.object({ orgId: z.string().min(1).max(128), userId: z.string().min(1).max(128) }),
  want: z.object({
    name: z.string().max(100),
    args: z.record(z.string(), z.unknown()),
    cursor: z.string().max(100).nullable(),
    maxAgeMs: z
      .number()
      .int()
      .min(0)
      .nullable()
      .transform((ms) => (ms === null ? null : Math.min(ms, MAX_REPLAY_MS))),
  }),
});

/** Same limits as create_order, so a draft that fits here always fits there. */
export const MAX_DRAFT_ITEMS = 20;
export const MAX_QUANTITY = 10_000;

export type DraftItem = { product: string; quantity: number };

export type Draft = {
  draftId: string;
  customer: string | null;
  items: DraftItem[];
  updatedAt: number;
};

export type AddItemResult =
  | { ok: true; draft: Draft }
  | { ok: false; reason: "too_many_items" | "quantity_too_large" | "submitting"; draft: Draft | null };

export type RateCheck = { ok: true } | { ok: false; retryAfterSeconds: number };

/** The rolling window the write limit is counted over. */
export const RATE_WINDOW_MS = 60_000;

export type SubmittedOrder = { orderNo: string; orderId: string; at: number };

/** How long a request on the approval page stays open, a yes stays usable, and a no stays a no. */
export const APPROVAL_TTL_MS = 5 * 60_000;
/** An expired request is kept this much longer, only so the person can be told it expired. */
const APPROVAL_KEEP_MS = 60 * 60_000;

/** What the person is asked on the approval page (src/confirm/page.ts). */
export type ApprovalRequest = {
  /** The digest of the tool and its checked arguments (src/confirm/gate.ts): one open request for each. */
  request: string;
  tool: string;
  access: string;
  /** Exactly what the page shows. A yes covers this text and no other. */
  summary: string;
  details: string | null;
  /** The request that asked, so the person's answer can be found next to it in the logs. */
  requestId: string;
};
export type Approval = ApprovalRequest & { id: string; status: "pending" | "approved" | "declined"; expired: boolean };

/** What submit_draft should do next. See beginSubmit. */
export type BeginSubmit =
  | { state: "started"; draft: Draft & { customer: string } }
  | { state: "no_draft"; last: SubmittedOrder | null }
  | { state: "no_customer"; draft: Draft }
  | { state: "in_progress" }
  | { state: "uncertain" };

/** A submit that started less than this long ago may still be running. */
const IN_PROGRESS_MS = 2 * 60_000;
/** A draft nobody has touched for this long is thrown away by the alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60_000;
/** How long the record of a finished submit is kept, so a late retry still finds its order. */
export const SUBMISSION_TTL_MS = 7 * 24 * 60 * 60_000;

/** A repeated submit within this long of a finished one gets the same order back. */
export const RETRY_WINDOW_MS = 10 * 60_000;

/**
 * One object per signed-in user, named org:<orgId>:user:<userId> (see
 * stub.ts). It holds that user's draft order, their rate limit and, from step
 * 15, their event subscriptions (event-state.ts). It is a storage service, not an MCP session: any request from any
 * client reaches the same object, and it never talks to Neon.
 *
 * Every method does its storage work without an await in the middle, so it
 * runs as one uninterrupted step.
 */
export class UserState extends DurableObject<Env> {
  private readonly events: EventState;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.events = new EventState(ctx, env.ORDER_IMPORTS);
    // Runs before the first request is delivered, so the tables always exist.
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS draft (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          draft_id TEXT NOT NULL,
          customer TEXT,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS draft_items (
          product_key TEXT PRIMARY KEY,
          product TEXT NOT NULL,
          quantity INTEGER NOT NULL,
          position INTEGER NOT NULL
        );
        -- One row per write call in the last minute: a rolling window, so the limit is exact.
        CREATE TABLE IF NOT EXISTS write_calls (at INTEGER NOT NULL);
        -- One row per counted call in a named window (checkWindow): the read limit, and the server-wide caps.
        CREATE TABLE IF NOT EXISTS window_calls (bucket TEXT NOT NULL, expires_at INTEGER NOT NULL, weight INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS window_calls_bucket ON window_calls (bucket, expires_at);
        -- One row per confirmation already used (src/confirm/gate.ts): a sealed confirmation works once.
        CREATE TABLE IF NOT EXISTS used_confirmations (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
        -- One row per request waiting for, or holding, a person's answer on the approval page.
        CREATE TABLE IF NOT EXISTS approvals (
          id TEXT PRIMARY KEY,
          request TEXT NOT NULL UNIQUE,
          tool TEXT NOT NULL,
          access TEXT NOT NULL,
          summary TEXT NOT NULL,
          details TEXT,
          request_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
          expires_at INTEGER NOT NULL
        );
        -- One row per submitted draft: the retry guard that replaces a Neon column.
        CREATE TABLE IF NOT EXISTS submissions (
          draft_id TEXT PRIMARY KEY,
          status TEXT NOT NULL CHECK (status IN ('submitting', 'done')),
          order_no TEXT,
          order_id TEXT,
          at INTEGER NOT NULL
        );
      `);
      this.events.createTables();
    });
  }

  /**
   * Spends a confirmation: true the first time a nonce is seen, false after.
   * The nonce is inside a sealed confirmation (src/confirm/gate.ts), which the
   * codec already limits to one user, one tool, one set of arguments and a few
   * minutes; this makes it work once. Insert-or-ignore in one step, so two
   * simultaneous uses can't both win. The row stays until the confirmation
   * could no longer be valid anyway, and the alarm then removes it.
   */
  async consumeConfirmation(nonce: string, expiresAt: number): Promise<boolean> {
    const first = this.ctx.storage.transactionSync(
      () => this.ctx.storage.sql.exec("INSERT OR IGNORE INTO used_confirmations (nonce, expires_at) VALUES (?, ?)", nonce, expiresAt).rowsWritten > 0,
    );
    // So the row is removed when it can no longer matter, even if nothing else wakes this object.
    if (first) await this.scheduleAlarm();
    return first;
  }

  // ------------------------------------------------------------- approvals
  // Requests from apps that can't show a form (src/confirm/). An app can open one and spend a yes. Only the approval
  // page calls decideApproval, for the signed-in person.

  private approvalWhere(column: "id" | "request", value: string): Approval | null {
    const row = this.ctx.storage.sql
      .exec<{ id: string; request: string; tool: string; access: string; summary: string; details: string | null; request_id: string; status: Approval["status"]; expires_at: number }>(
        `SELECT * FROM approvals WHERE ${column} = ?`,
        value,
      )
      .toArray()[0];
    if (!row) return null;
    const { request_id: requestId, expires_at: expiresAt, ...rest } = row;
    return { ...rest, requestId, expired: expiresAt <= Date.now() };
  }

  getApproval(id: string): Approval | null {
    return this.approvalWhere("id", id);
  }

  findApproval(request: string): Approval | null {
    return this.approvalWhere("request", request);
  }

  /** The ID of an open request that says exactly this: the one already waiting, or a new one in its place. */
  async openApproval(ask: ApprovalRequest): Promise<string> {
    const id = this.ctx.storage.transactionSync((): string => {
      const open = this.findApproval(ask.request);
      if (open && !open.expired && open.status === "pending" && open.summary === ask.summary && open.details === ask.details) return open.id;
      const fresh = crypto.randomUUID();
      this.ctx.storage.sql.exec("DELETE FROM approvals WHERE request = ?", ask.request);
      this.ctx.storage.sql.exec(
        "INSERT INTO approvals (id, request, tool, access, summary, details, request_id, status, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
        fresh, ask.request, ask.tool, ask.access, ask.summary, ask.details, ask.requestId, Date.now() + APPROVAL_TTL_MS,
      );
      return fresh;
    });
    await this.scheduleAlarm();
    return id;
  }

  /**
   * Records the person's answer. A yes can still be changed to a no until it is used; a no is final. The time
   * starts again at the answer, so someone who read slowly still has time to go back to the chat.
   */
  async decideApproval(id: string, decision: "approved" | "declined"): Promise<{ status: Approval["status"] | null; changed: boolean }> {
    const result = this.ctx.storage.transactionSync(() => {
      const open = this.getApproval(id);
      if (!open || open.expired) return { status: null, changed: false };
      if (open.status === "declined" || open.status === decision) return { status: open.status, changed: false };
      this.ctx.storage.sql.exec("UPDATE approvals SET status = ?, expires_at = ? WHERE id = ?", decision, Date.now() + APPROVAL_TTL_MS, id);
      return { status: decision, changed: true };
    });
    await this.scheduleAlarm();
    return result;
  }

  /** Uses up a yes: true for one caller only, however many ask at once. */
  spendApproval(id: string): boolean {
    return this.ctx.storage.sql.exec("DELETE FROM approvals WHERE id = ? AND status = 'approved' AND expires_at > ?", id, Date.now()).rowsWritten > 0;
  }

  /** Forgets a request. True for the caller that removed it. */
  dropApproval(id: string): boolean {
    return this.ctx.storage.sql.exec("DELETE FROM approvals WHERE id = ?", id).rowsWritten > 0;
  }

  /**
   * Counts one write call and says whether it may go ahead: at most `limit`
   * calls in any rolling minute. Calls to one object run one at a time, so two
   * simultaneous calls can never both take the last slot. A refused call isn't
   * counted, so waiting out retryAfterSeconds always works.
   */
  checkRate(limit: number): RateCheck {
    return this.ctx.storage.transactionSync((): RateCheck => {
      const sql = this.ctx.storage.sql;
      const now = Date.now();
      sql.exec("DELETE FROM write_calls WHERE at <= ?", now - RATE_WINDOW_MS);
      const recent = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM write_calls").one();
      if (recent.n >= limit) {
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(((recent.oldest ?? now) + RATE_WINDOW_MS - now) / 1000)) };
      }
      sql.exec("INSERT INTO write_calls (at) VALUES (?)", now);
      return { ok: true };
    });
  }

  /**
   * A rolling-window counter for a named bucket: at most `limit` in any `windowMs`. A call counts as `weight`
   * (a costly call counts as more than one). A refused call isn't counted, so waiting out retryAfterSeconds
   * always works. One step, so two simultaneous calls can't both take the last slot.
   *
   * It serves two jobs: a person's read limit (bucket "read" in their own object), and the limits that belong
   * to no person, in the one object named server:limits (src/state/stub.ts), such as the registration cap.
   * `now` is a parameter only so a test can move the clock. Rows older than their window are removed on every
   * call, so a quiet object keeps at most one window's worth.
   */
  checkWindow(bucket: string, limit: number, windowMs: number, weight = 1, now = Date.now()): RateCheck {
    return this.ctx.storage.transactionSync((): RateCheck => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM window_calls WHERE expires_at <= ?", now);
      // A call heavier than the whole limit could never pass, so it counts as the whole limit instead.
      const cost = Math.min(Math.max(1, weight), Math.max(1, limit));
      const used = sql.exec<{ n: number }>("SELECT coalesce(sum(weight), 0) AS n FROM window_calls WHERE bucket = ?", bucket).one().n;
      if (used + cost > limit) {
        // The call fits once enough weight has expired. Walk the rows from the oldest until enough is freed.
        let stillNeeded = used + cost - limit;
        let freedAt = now + windowMs;
        for (const row of sql.exec<{ expires_at: number; weight: number }>(
          "SELECT expires_at, weight FROM window_calls WHERE bucket = ? ORDER BY expires_at",
          bucket,
        )) {
          stillNeeded -= row.weight;
          freedAt = row.expires_at;
          if (stillNeeded <= 0) break;
        }
        return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((freedAt - now) / 1000)) };
      }
      sql.exec("INSERT INTO window_calls (bucket, expires_at, weight) VALUES (?, ?, ?)", bucket, now + windowMs, cost);
      return { ok: true };
    });
  }

  getDraft(): Draft | null {
    const sql = this.ctx.storage.sql;
    const head = sql.exec<{ draft_id: string; customer: string | null; updated_at: number }>(
      "SELECT draft_id, customer, updated_at FROM draft WHERE id = 1",
    ).toArray()[0];
    if (!head) return null;
    const items = sql
      .exec<{ product: string; quantity: number }>("SELECT product, quantity FROM draft_items ORDER BY position")
      .toArray();
    return { draftId: head.draft_id, customer: head.customer, items, updatedAt: head.updated_at };
  }

  /** Adds a product (quantities add up if it is already there). The first call starts a new draft. */
  async addItem(input: { product: string; quantity: number; customer?: string }): Promise<AddItemResult> {
    const result = this.ctx.storage.transactionSync((): AddItemResult => {
      const sql = this.ctx.storage.sql;
      const now = Date.now();
      const existing = this.getDraft();
      if (existing && this.submissionOf(existing.draftId)?.status === "submitting") {
        return { ok: false, reason: "submitting", draft: existing } as const;
      }
      const key = input.product.toLowerCase();
      const current = sql
        .exec<{ quantity: number }>("SELECT quantity FROM draft_items WHERE product_key = ?", key)
        .toArray()[0];

      if (!current && (existing?.items.length ?? 0) >= MAX_DRAFT_ITEMS) {
        return { ok: false, reason: "too_many_items", draft: existing } as const;
      }
      const quantity = (current?.quantity ?? 0) + input.quantity;
      if (quantity > MAX_QUANTITY) {
        return { ok: false, reason: "quantity_too_large", draft: existing } as const;
      }

      if (!existing) {
        sql.exec(
          "INSERT INTO draft (id, draft_id, customer, updated_at) VALUES (1, ?, ?, ?)",
          crypto.randomUUID(),
          input.customer ?? null,
          now,
        );
      } else {
        sql.exec(
          "UPDATE draft SET customer = coalesce(?, customer), updated_at = ? WHERE id = 1",
          input.customer ?? null,
          now,
        );
      }
      if (current) {
        sql.exec("UPDATE draft_items SET quantity = ? WHERE product_key = ?", quantity, key);
      } else {
        sql.exec(
          "INSERT INTO draft_items (product_key, product, quantity, position) VALUES (?, ?, ?, ?)",
          key,
          input.product,
          quantity,
          existing?.items.length ?? 0,
        );
      }
      return { ok: true, draft: this.getDraft()! } as const;
    });
    // Every change pushes the draft's expiry a day out.
    if (result.ok) await this.scheduleAlarm();
    return result;
  }

  /**
   * Empties the draft. A submit that started under two minutes ago may still be
   * writing the order, so that blocks a clear; an older one is the stuck case
   * (see beginSubmit), and clearing is how the user abandons it.
   */
  async clearDraft(): Promise<"cleared" | "none" | "in_progress"> {
    const outcome = this.ctx.storage.transactionSync((): "cleared" | "none" | "in_progress" => {
      const draft = this.getDraft();
      if (!draft) return "none";
      const sub = this.submissionOf(draft.draftId);
      if (sub?.status === "submitting" && Date.now() - sub.at < IN_PROGRESS_MS) return "in_progress";
      this.dropDraft(draft.draftId);
      return "cleared";
    });
    await this.scheduleAlarm();
    return outcome;
  }

  /**
   * Step one of an idempotent submit. In one uninterrupted call it checks the
   * draft and, if it may be sent, marks it "submitting" before the caller
   * awaits Neon, so a second submit at the same moment is turned away.
   *
   * Remaining gap: if the Worker dies after Neon commits but before
   * completeSubmit, the draft stays "submitting" and a retry gets "uncertain":
   * the order may exist, so the user checks list_orders instead of risking a
   * double. Exactly-once would need a draft id column in Neon.
   */
  beginSubmit(): BeginSubmit {
    return this.ctx.storage.transactionSync((): BeginSubmit => {
      const draft = this.getDraft();
      if (!draft) {
        const last = this.ctx.storage.sql
          .exec<{ order_no: string; order_id: string; at: number }>(
            "SELECT order_no, order_id, at FROM submissions WHERE status = 'done' ORDER BY at DESC LIMIT 1",
          )
          .toArray()[0];
        return { state: "no_draft", last: last ? { orderNo: last.order_no, orderId: last.order_id, at: last.at } : null };
      }
      const sub = this.submissionOf(draft.draftId);
      if (sub?.status === "submitting") {
        return Date.now() - sub.at < IN_PROGRESS_MS ? { state: "in_progress" } : { state: "uncertain" };
      }
      if (!draft.customer) return { state: "no_customer", draft };
      this.ctx.storage.sql.exec(
        "INSERT INTO submissions (draft_id, status, at) VALUES (?, 'submitting', ?)",
        draft.draftId,
        Date.now(),
      );
      return { state: "started", draft: { ...draft, customer: draft.customer } };
    });
  }

  /** Step two: the order is saved. Records its ids and empties the draft. */
  async completeSubmit(draftId: string, orderNo: string, orderId: string): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE submissions SET status = 'done', order_no = ?, order_id = ?, at = ? WHERE draft_id = ?",
        orderNo,
        orderId,
        Date.now(),
        draftId,
      );
      this.dropDraft(draftId, false);
    });
    await this.scheduleAlarm();
  }

  /** Nothing was saved (a name wasn't found, the database was down): the draft can be edited and sent again. */
  abortSubmit(draftId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM submissions WHERE draft_id = ? AND status = 'submitting'", draftId);
  }

  /**
   * The alarm: housekeeping an idle object does for itself. It throws away a
   * draft left untouched for 24 hours (with the "submitting" marker an
   * abandoned, unconfirmed submit left behind), forgets finished submissions
   * after 7 days and old rate-limit rows, expires event subscriptions and
   * delivery records, once a day asks the queue for an events sweep while this
   * person follows any event, then sets the next alarm if anything
   * is left to expire. With no requests and nothing to expire the object just
   * sleeps: it costs nothing and is evicted from memory.
   *
   * Cloudflare runs an alarm at least once and retries one that throws, so
   * everything here is safe to run twice.
   */
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const draft = this.getDraft();
    if (draft && now - draft.updatedAt >= DRAFT_TTL_MS) {
      const sub = this.submissionOf(draft.draftId);
      // A submit started moments ago is still writing the order: leave the draft, look again soon.
      if (!(sub?.status === "submitting" && now - sub.at < IN_PROGRESS_MS)) this.dropDraft(draft.draftId);
    }
    sql.exec("DELETE FROM submissions WHERE status = 'done' AND at <= ?", now - SUBMISSION_TTL_MS);
    sql.exec("DELETE FROM write_calls WHERE at <= ?", now - RATE_WINDOW_MS);
    sql.exec("DELETE FROM used_confirmations WHERE expires_at <= ?", now);
    sql.exec("DELETE FROM approvals WHERE expires_at <= ?", now - APPROVAL_KEEP_MS);
    await this.events.onAlarm(now);
    await this.scheduleAlarm();
  }

  // ---------------------------------------------------------------- events
  // Thin wrappers: the work is in event-state.ts, and most changes move the alarm.

  beforeSubscribe(id: string, url: string) {
    return this.events.beforeSubscribe(id, url);
  }

  async subscribe(owner: Owner, input: SubscriptionInput) {
    const result = this.events.subscribe(owner, input);
    await this.scheduleAlarm();
    return result;
  }

  async unsubscribe(id: string): Promise<void> {
    this.events.unsubscribe(id);
    await this.scheduleAlarm();
  }

  async dropEventSubscriptions() {
    const targets = this.events.dropAll();
    await this.scheduleAlarm();
    return targets;
  }

  async wantsEvent(event: StoredEvent) {
    const wants = this.events.wants(event);
    if (wants.webhooks.length > 0) await this.scheduleAlarm();
    return wants;
  }

  async pushEvent(event: StoredEvent): Promise<void> {
    this.events.push(event);
    await this.scheduleAlarm();
  }

  pendingDelivery(subscriptionId: string, eventId: string) {
    return this.events.pendingDelivery(subscriptionId, eventId);
  }

  recordAttempt(subscriptionId: string, eventId: string, outcome: AttemptOutcome): void {
    this.events.recordAttempt(subscriptionId, eventId, outcome);
  }

  /**
   * The one thing this object serves over fetch: a live connection's WebSocket
   * (src/events/stream.ts), because only a fetch can return one. Reachable only
   * from our own Worker, which checked the caller and the arguments.
   */
  override async fetch(request: Request): Promise<Response> {
    // Only our own Worker calls this, but what it sends includes the app's own filter and cursor, so it is
    // checked here too instead of trusted: a bad value is a 400, never an exception inside the object.
    let opened: z.infer<typeof OpenStream>;
    try {
      opened = OpenStream.parse(JSON.parse(new URL(request.url).searchParams.get("open") ?? "{}"));
    } catch {
      return new Response(null, { status: 400 });
    }
    const { owner, want } = opened;
    const socket = this.events.openStream(owner, want);
    if (!socket) return new Response(null, { status: 429 });
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: socket });
  }

  /** The other end closed (or vanished): finish the closing handshake. */
  override webSocketClose(socket: WebSocket): void {
    try {
      socket.close(1000);
    } catch {
      // Already closed.
    }
  }

  /** Sets the one alarm to the soonest thing that will expire, or removes it when nothing will. */
  private async scheduleAlarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const times: number[] = this.events.alarmTimes();
    const draft = this.getDraft();
    if (draft) {
      const sub = this.submissionOf(draft.draftId);
      times.push(
        sub?.status === "submitting" ? Math.max(draft.updatedAt + DRAFT_TTL_MS, sub.at + IN_PROGRESS_MS) : draft.updatedAt + DRAFT_TTL_MS,
      );
    }
    const oldest = sql.exec<{ at: number | null }>("SELECT min(at) AS at FROM submissions WHERE status = 'done'").one().at;
    if (oldest !== null) times.push(oldest + SUBMISSION_TTL_MS);
    const spent = sql.exec<{ at: number | null }>("SELECT min(expires_at) AS at FROM used_confirmations").one().at;
    if (spent !== null) times.push(spent);
    const approval = sql.exec<{ at: number | null }>("SELECT min(expires_at) AS at FROM approvals").one().at;
    if (approval !== null) times.push(approval + APPROVAL_KEEP_MS);
    if (times.length === 0) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.min(...times));
  }

  private submissionOf(draftId: string) {
    return this.ctx.storage.sql
      .exec<{ status: "submitting" | "done"; at: number }>("SELECT status, at FROM submissions WHERE draft_id = ?", draftId)
      .toArray()[0];
  }

  /** Removes the draft; the submission row goes too unless it is the record of a finished order. */
  private dropDraft(draftId: string, dropSubmission = true): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM draft_items");
    sql.exec("DELETE FROM draft");
    if (dropSubmission) sql.exec("DELETE FROM submissions WHERE draft_id = ? AND status = 'submitting'", draftId);
  }
}
