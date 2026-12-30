import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { userState } from "../state/stub";
import { MAX_DRAFT_ITEMS } from "../state/user-state";
import { registerTenantTool } from "../tenant/tool";
import { customerSchema, itemSchema } from "./create-order";
import { draftResult, draftSchema } from "./draft-shared";
import { toolError } from "./errors";

// No user or company argument: the draft belongs to the caller's own UserState object, named from the token.
export function registerAddToDraft(server: McpServer, _env: Env): void {
  registerTenantTool(
    server,
    "add_to_draft",
    {
      title: "Add a product to the draft order",
      description:
        "Adds one product and quantity to the user's draft order, which is kept between messages. " +
        "Use it while the user is still building an order and may add more; if they gave every detail and the order is final, use create_order. " +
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
      access: "write",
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
}
