import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

/**
 * Builds a brand-new MCP server for one request.
 *
 * The handler in index.ts calls this on every request, so no request ever
 * sees another request's server or state. Tools are registered here, never
 * at module level.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
