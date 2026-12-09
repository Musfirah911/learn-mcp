import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

/**
 * Builds a brand-new MCP server for one request.
 *
 * The handler in index.ts calls this on every request, so no request ever
 * sees another request's server or state. Tools are registered here, never
 * at module level.
 *
 * The factory gets no `env` argument, so the bindings come from
 * `cloudflare:workers` and are passed to each tool. They are handles to
 * Cloudflare services and secrets, not data: business data lives in Neon and
 * sign-in data in D1.
 *
 * The KV notes from steps 2 to 4 are gone. The sales tools accept no SQL:
 * the model picks a named question or gives values, and every query is fixed
 * in src/sales/ and runs inside forTenant, scoped to the caller's company.
 * Five are read-only; create_order is the one write.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  registerListCompanyMembers(server, env);
  registerDescribeSchema(server, env);
  registerAnswerBusinessQuestion(server, env);
  registerCompareDesigns(server, env);
  registerListOrders(server, env);
  registerGetSalesSummary(server, env);
  registerCreateOrder(server, env);

  return server;
}
