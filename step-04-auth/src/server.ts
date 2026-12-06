import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerNoteResources } from "./resources/notes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";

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
 *
 * `notesChanged` tells clients listening on subscriptions/listen that the list
 * of note resources changed. index.ts supplies it from the handler, because
 * the handler, not this short-lived server, owns the open streams.
 */
export function createServer(notesChanged: () => void): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  registerListNotes(server, env);
  registerGetNote(server, env);
  registerCreateNote(server, env, notesChanged);
  registerDeleteNote(server, env, notesChanged);
  registerListCompanyMembers(server, env);

  registerNoteResources(server, env);
  registerSummarizeNotes(server);

  return server;
}
