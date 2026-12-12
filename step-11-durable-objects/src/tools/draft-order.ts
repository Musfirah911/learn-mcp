import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { createOrder } from "../sales/create-order";
import { userState } from "../state/stub";
import { MAX_DRAFT_ITEMS, RETRY_WINDOW_MS, type Draft } from "../state/user-state";
import { registerTenantTool } from "../tenant/tool";
import { createdOrderSchema, customerSchema, describeCreated, itemSchema, notFound, todayUtc } from "./create-order";
import { storageError, nothingSaved, toolError } from "./errors";

// The draft order: built over several calls, kept in the caller's own
// UserState Durable Object (src/state/), sent to Neon only by submit_draft.
// No tool takes a user or company: the object is named from the token.

const draftSchema = z.object({
  has_draft: z.boolean(),
  draft_id: z.string().nullable().describe("Identifies this draft. A new one starts after each submit or clear."),
  customer: z.string().nullable().describe("Who the order is for, as given. Checked only when the draft is submitted."),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })).describe("The products so far, in the order added."),
  item_count: z.number().int(),
});

function draftResult(draft: Draft | null, headline: string) {
  const items = draft?.items ?? [];
  const text = [
    headline,
    ...(draft
      ? [
          `Customer: ${draft.customer ?? "not set yet"}`,
          ...items.map((i) => `- ${i.product}: ${i.quantity}`),
        ]
      : []),
  ].join("\n");
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      has_draft: draft !== null,
      draft_id: draft?.draftId ?? null,
      customer: draft?.customer ?? null,
      items,
      item_count: items.length,
    },
  };
}

export function registerDraftTools(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "add_to_draft",
    {
      title: "Add a product to the draft order",
      description:
        "Adds one product and quantity to the user's draft order, which is kept between messages. " +
        "Nothing is saved as an order yet: call submit_draft when the user says the order is complete. " +
        "Adding a product already in the draft adds to its quantity. Pass customer on the first call, or any later call to change it. " +
        "The draft holds at most 20 products and expires after 24 hours without changes.",
      inputSchema: z.strictObject({
        customer: customerSchema.optional().describe(
          "The customer's email (preferred) or exact name. Leave it out to keep the one already on the draft.",
        ),
        ...itemSchema.shape,
      }),
      outputSchema: draftSchema,
      annotations: {
        // Changes only the caller's own draft, never an order. Adding twice
        // adds twice, so it is not idempotent.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, product, quantity }, tenant) => {
      const result = await userState(tenant).addItem({ product, quantity, ...(customer ? { customer } : {}) });
      if (result.ok) return draftResult(result.draft, `Added ${quantity} x ${product}. The draft has ${result.draft.items.length} product(s):`);
      switch (result.reason) {
        case "too_many_items":
          return toolError(`The draft already has ${MAX_DRAFT_ITEMS} products, the most one order can hold. Call submit_draft, then start another draft.`);
        case "quantity_too_large":
          return toolError(`That would make more than 10000 of ${product} on the draft. Lower the quantity.`);
        case "submitting":
          return toolError("The draft is being submitted right now. Wait a moment, then call view_draft to see whether it went through.");
      }
    },
  );

  registerTenantTool(
    server,
    "view_draft",
    {
      title: "View the draft order",
      description: "Shows the user's draft order: the customer and each product with its quantity. Changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: draftSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, tenant) => {
      const draft = await userState(tenant).getDraft();
      return draftResult(draft, draft ? `The draft has ${draft.items.length} product(s):` : "There is no draft order. Use add_to_draft to start one.");
    },
  );

  registerTenantTool(
    server,
    "clear_draft",
    {
      title: "Discard the draft order",
      description:
        "Throws away the user's whole draft order. This can't be undone, so confirm with the user first. " +
        "It does not touch orders already submitted. It is also how to abandon a draft whose submit result is unknown.",
      inputSchema: z.strictObject({}),
      outputSchema: draftSchema,
      annotations: {
        // Deletes the draft's contents for good, but it is safe to repeat.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) => {
      const outcome = await userState(tenant).clearDraft();
      if (outcome === "in_progress") {
        return toolError("The draft is being submitted right now, so it can't be cleared. Wait a minute, then call view_draft.");
      }
      return draftResult(null, outcome === "cleared" ? "The draft was discarded." : "There was no draft to discard.");
    },
  );

  registerTenantTool(
    server,
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Turns the user's draft order into a real sales order, charging catalog prices, then empties the draft. " +
        "Needs a customer and at least one product on the draft. Confirm the draft with the user first (view_draft). " +
        "Safe to repeat: if the same draft was already submitted, it returns that order and creates no second one. " +
        "If a name isn't found, nothing is saved and the draft stays: fix it with add_to_draft and submit again.",
      inputSchema: z.strictObject({
        order_date: z.iso
          .date({ error: "order_date must be a date written YYYY-MM-DD." })
          .optional()
          .describe("The order's date, YYYY-MM-DD, today or earlier. Leave it out for today (UTC)."),
      }),
      outputSchema: z.object({
        order_no: z.string().describe("The order's number, such as SO-2025-0306."),
        order_id: z.string(),
        already_submitted: z.boolean().describe("True when this call found the order already created and made no new one."),
        order: createdOrderSchema.optional().describe("The full order, present when this call created it."),
      }),
      annotations: {
        // It adds an order but never changes or deletes one. Repeating it is
        // safe: the draft's submission is recorded, so the same draft never
        // makes a second order.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ order_date }, tenant) => {
      const today = todayUtc();
      const orderDate = order_date ?? today;
      if (orderDate > today) {
        return toolError(`Nothing was submitted: order_date ${orderDate} is in the future. Use today (${today}) or an earlier date.`);
      }

      const state = userState(tenant);
      const begin = await state.beginSubmit();
      switch (begin.state) {
        case "no_draft": {
          const { last } = begin;
          if (last && Date.now() - last.at < RETRY_WINDOW_MS) {
            return {
              content: [{ type: "text" as const, text: `Already submitted as ${last.orderNo}. There is nothing left to submit, so no second order was made.` }],
              structuredContent: { order_no: last.orderNo, order_id: last.orderId, already_submitted: true },
            };
          }
          return toolError("There is no draft to submit. Use add_to_draft to build one first.");
        }
        case "no_customer":
          return toolError("The draft has no customer yet. Ask the user who the order is for, then call add_to_draft with customer, and submit again.");
        case "in_progress":
          return toolError("This draft is being submitted right now. Wait a moment and call view_draft: if the draft is gone, it went through.");
        case "uncertain":
          return toolError(
            "An earlier submit of this draft didn't report back, so the order may already exist. " +
              "Check list_orders first. If it's there, call clear_draft. If not, call clear_draft and rebuild the draft with add_to_draft.",
          );
        case "started":
          break;
      }

      const { draft } = begin;
      try {
        // org_id comes only from the token, inside forTenant.
        const outcome = await forTenant(env, tenant, (db) =>
          createOrder(db, tenant.orgId, { customer: draft.customer, items: draft.items, orderDate }),
        );
        if (!outcome.ok) {
          await state.abortSubmit(draft.draftId);
          return toolError(`${notFound(outcome)} The draft is unchanged.`);
        }
        // Only now is the order known to be saved, so only now is the draft cleared.
        await state.completeSubmit(draft.draftId, outcome.order.order_no, outcome.orderId);
        return {
          content: [{ type: "text" as const, text: describeCreated(outcome.order) }],
          structuredContent: { order_no: outcome.order.order_no, order_id: outcome.orderId, already_submitted: false, order: outcome.order },
        };
      } catch (error) {
        // Postgres rejected the order before commit: nothing was saved, so the
        // draft goes back to editable and can be sent again.
        if (nothingSaved(error)) {
          await state.abortSubmit(draft.draftId);
          return storageError("submit_draft", error, "Nothing was saved and the draft is unchanged; fix it with add_to_draft or try again in a moment.");
        }
        // The database failed, and we can't tell whether the commit happened
        // before the failure. So the draft stays marked "submitting" instead of
        // being released: a retry is told to check list_orders rather than
        // risk a second order.
        return storageError(
          "submit_draft",
          error,
          "The order may or may not have been saved. Call list_orders to check, then clear_draft; if it isn't there, rebuild the draft and submit again.",
        );
      }
    },
  );
}
