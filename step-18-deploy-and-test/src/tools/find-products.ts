import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { forTenant } from "../db/client";
import { embed } from "../search/embed";
import { nearestProducts } from "../search/queries";
import { productThresholdFor } from "../search/thresholds";
import { registerTenantTool } from "../tenant/tool";
import { toolError, withStorage } from "./errors";
import { quoteValue } from "./untrusted";
import { text } from "./validation";
import { tagFailure } from "../observability";

const inputSchema = z.strictObject({
  query: text("query", 200, 3)
    .describe("What the customer needs, in plain words, such as \"something to stop pipe leaks\"."),
  limit: z.number().int().min(1).max(10).optional().describe("How many products at most. Default 5."),
});

const outputSchema = z.object({
  abstained: z.boolean().describe("True when no product description was close enough."),
  message: z.string().optional(),
  products: z.array(
    z.object({
      name: z.string(),
      price: z.number().describe("List price in US dollars."),
      description: z.string(),
      similarity: z.number().describe("How close the description is to the query, 0 to 1."),
    }),
  ),
});

const NONE_MESSAGE =
  "No product description is close enough to this request. Tell the user nothing in the catalog matches, and don't invent a product.";

export function registerFindProducts(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Finds products in the user's own company's catalog by what they do, not by their exact name, by comparing the request " +
        "with each product's description. Use it when the user describes a need (\"something for cutting metal\"). " +
        "To see past orders that include a product, use list_orders. Name the products you recommend, with their price, " +
        "and only recommend products this tool returned. If abstained is true, say nothing matched.",
      inputSchema,
      outputSchema,
      access: "read",
      untrustedText: true,
      // Embeds the request with Workers AI on every call, so it counts as several reads (SECURITY.md R9).
      heavy: true,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }, tenant) => {
      let embedded;
      try {
        embedded = await embed(env, [query]);
      } catch {
        return tagFailure(toolError("The request couldn't be turned into a search just now. Try again in a moment."), "error", "ai");
      }
      const vector = embedded.vectors[0]!;
      const threshold = productThresholdFor(embedded.model);

      return withStorage("find_products", "Try again in a moment.", async () => {
        const nearest = await forTenant(env, tenant, (db) => nearestProducts(db, tenant.orgId, vector, embedded.model, limit ?? 5));
        const products = nearest.filter((p) => p.similarity >= threshold);

        if (products.length === 0) {
          return {
            content: [{ type: "text" as const, text: NONE_MESSAGE }],
            structuredContent: { abstained: true, message: NONE_MESSAGE, products: [] },
          };
        }
        const text = products.map((p) => `- ${quoteValue(p.name)}, ${p.price.toFixed(2)} USD (${p.similarity.toFixed(2)}): ${quoteValue(p.description, 300)}`).join("\n");
        return {
          content: [{ type: "text" as const, text: `Closest products:\n${text}` }],
          structuredContent: { abstained: false, products },
        };
      });
    },
  );
}
