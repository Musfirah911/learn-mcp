import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Built once when the Worker starts. That is safe because the handler holds no
// request data: it calls createServer() to get a fresh server for every request.
//
// The handler also owns the open subscriptions/listen streams, so list-changed
// notifications go through its notify controls. The arrow function reads
// mcpHandler only when a tool calls it, long after this line has run.
const mcpHandler = createMcpHandler(
  () => createServer(() => mcpHandler.notify.resourcesChanged()),
  { route: MCP_ROUTE },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      return mcpHandler(request, env, ctx);
    }

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
