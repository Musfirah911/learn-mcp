import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { forTenant } from "../db/client";
import { publishEvents } from "../events/emit";
import { createOrder } from "../sales/create-order";
import { userState } from "../state/stub";
import { RETRY_WINDOW_MS } from "../state/user-state";
import { tenantEnvelope } from "../tenant/keys";
import { registerTenantTool } from "../tenant/tool";
import { createdOrderSchema, describeCreated, notFound, todayUtc } from "./create-order";
import { nothingSaved, storageError, toolError } from "./errors";
import { dateField } from "./validation";

// No user or company argument: the draft belongs to the caller's own UserState object, named from the token.
export function registerSubmitDraft(server: McpServer, env: Env): void {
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
        order_date: dateField("order_date")
          .optional()
          .describe("The order's date, YYYY-MM-DD, today or earlier. Leave it out for today (UTC)."),
        confirmation_token: confirmationTokenField,
      }),
      outputSchema: z.object({
        order_no: z.string().describe("The order's number, such as SO-2025-0306."),
        order_id: z.string(),
        already_submitted: z.boolean().describe("True when this call found the order already created and made no new one."),
        order: createdOrderSchema.optional().describe("The full order, present when this call created it."),
      }),
      access: "write",
      untrustedText: true,
      confirm: {
        word: "SUBMIT",
        describe: async ({ order_date }, tenant) => {
          const draft = await userState(tenant).getDraft();
          // With no draft the tool may still answer "already submitted" for one sent a moment ago (that is how a
          // retry stays safe), so this asks anyway, and says what will then happen.
          if (!draft) {
            return "Submit your draft order. There is no draft right now: if you submitted one a moment ago you will be shown that order and no second one is made, otherwise nothing happens.";
          }
          // The tool would refuse this, so nobody is asked.
          if (!draft.customer) {
            return toolError("The draft has no customer yet. Ask the user who the order is for, then call add_to_draft with customer, and submit again.");
          }
          const items = draft.items.map((item) => `${item.quantity} x ${item.product}`).join(", ");
          return `Submit your draft as a real sales order for ${draft.customer} dated ${order_date ?? "today (UTC)"}: ${items}. Each line is charged the product's current catalog price, and the draft is emptied. An order can't be deleted here.`;
        },
      },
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
        return toolError(`Nothing was submitted: the order date ${orderDate} is in the future. Use today (${today}) or an earlier date.`);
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
            "An earlier try at sending this draft got no answer, so the order may already exist. " +
              "Check list_orders first. If it's there, call clear_draft. If not, call clear_draft and rebuild the draft with add_to_draft.",
          );
        case "started":
          break;
      }

      const { draft } = begin;
      try {
        // org_id comes only from the token, inside forTenant.
        const outcome = await forTenant(env, tenant, (db) =>
          createOrder(db, tenantEnvelope(tenant), { customer: draft.customer, items: draft.items, orderDate }),
        );
        if (!outcome.ok) {
          await state.abortSubmit(draft.draftId);
          return toolError(`${notFound(outcome)} The draft is unchanged.`);
        }
        // Only now is the order known to be saved, so only now is the draft cleared.
        await state.completeSubmit(draft.draftId, outcome.order.order_no, outcome.orderId);
        // It never throws: the order is saved whatever happens to the queue.
        await publishEvents(env, tenantEnvelope(tenant), outcome.eventIds);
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
