import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { orderFormChoices } from "../sales/order-form";
import { registerTenantTool } from "../tenant/tool";
import { ORDER_FORM_URI } from "../widgets/resources";
import { withStorage } from "./errors";

const outputSchema = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string() })).describe("The company's customers to pick from (at most 50)."),
  products: z.array(z.object({ name: z.string(), price: z.number().describe("List price in US dollars.") })).describe("The company's products to pick from (at most 50)."),
  totals: z.object({ customers: z.number().int(), products: z.number().int() }).describe("How many customers and products there are in all."),
});

/**
 * Opens the order form. It only READS: it saves nothing. The form's Submit button
 * calls create_order through the host, and create_order does its own tenant
 * check on that call, exactly as if the model had called it.
 */
export function registerOpenOrderForm(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Shows the user an order-entry FORM (pick a customer, add products and quantities, submit) in hosts that support it. " +
        "Pick this when the user wants to place, enter, add or record a new order and hasn't named every customer, product and quantity: \"I need to enter an order\", \"new order for a customer\". " +
        "To look at existing orders use list_orders (a table); for sales totals use get_sales_summary (a chart). " +
        "Opening the form saves nothing: the order is created only when the user submits it. " +
        "If the user has given the customer, every product and quantity and the order is final, confirm them and call create_order instead; if they are still adding items, use add_to_draft.",
      inputSchema: z.strictObject({}),
      outputSchema,
      ui: { resourceUri: ORDER_FORM_URI },
      access: "read",
      untrustedText: true,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, tenant) =>
      withStorage("open_order_form", "Try again in a moment.", async () => {
        const choices = await forTenant(env, tenant, (db) => orderFormChoices(db, tenant.orgId));
        const text =
          choices.customers.length === 0 || choices.products.length === 0
            ? "The order form has nothing to pick from: this company has no customers or no products yet."
            : `Order form opened with ${choices.totals.customers} customers and ${choices.totals.products} products to pick from. ` +
              "Nothing is saved until the user submits it.";
        return { content: [{ type: "text" as const, text }], structuredContent: choices };
      }),
  );
}
