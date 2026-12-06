import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * Builds a brand-new MCP server for one request.
 *
 * The handler in index.ts calls this on every request, so no request ever
 * sees another request's server or state. Tools are registered here, never
 * at module level.
 *
 * The factory gets no `env` argument, so the bindings (NOTES) come from
 * `cloudflare:workers` and are passed to each tool. They are handles to
 * Cloudflare services, not data: the notes themselves live in KV.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  registerListNotes(server, env);
  registerGetNote(server, env);
  registerCreateNote(server, env);
  registerDeleteNote(server, env);

  return server;
}
