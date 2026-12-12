import { DurableObject } from "cloudflare:workers";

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
  | { ok: false; reason: "too_many_items" | "quantity_too_large"; draft: Draft | null };

/**
 * One object per signed-in user, named org:<orgId>:user:<userId> (see
 * stub.ts). It holds that user's draft order and, in later parts, their rate
 * limit. It is a storage service, not an MCP session: any request from any
 * client reaches the same object, and it never talks to Neon.
 *
 * Every method does its storage work without an await in the middle, so it
 * runs as one uninterrupted step.
 */
export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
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
      `);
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
  addItem(input: { product: string; quantity: number; customer?: string }): AddItemResult {
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const now = Date.now();
      const existing = this.getDraft();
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
  }

  /** Empties the draft. Returns whether there was one. */
  clearDraft(): boolean {
    return this.ctx.storage.transactionSync(() => {
      const had = this.getDraft() !== null;
      this.ctx.storage.sql.exec("DELETE FROM draft_items");
      this.ctx.storage.sql.exec("DELETE FROM draft");
      return had;
    });
  }
}
