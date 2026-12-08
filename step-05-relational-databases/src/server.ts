import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerListCompanyMembers } from "./tools/list-company-members";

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
 * The KV notes from steps 2 to 4 are gone. The read-only sales tools
 * (describe_schema, answer_business_question, compare_designs) are added here
 * once the sales schema exists.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-05",
    version: "0.1.0",
  });

  registerListCompanyMembers(server, env);

  return server;
}
