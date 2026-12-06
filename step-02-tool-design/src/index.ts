import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Built once when the Worker starts. That is safe because the handler holds no
// request data: it calls createServer() to get a fresh server for every request.
const mcpHandler = createMcpHandler(createServer, { route: MCP_ROUTE });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
