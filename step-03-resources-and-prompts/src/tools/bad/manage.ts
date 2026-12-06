import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

// ⚠️ DELIBERATELY BADLY DESIGNED, for the comparison in TOOL-DESIGN.md.
// It does the same job as delete_note (src/tools/delete-note.ts), but:
//   - a vague name ("manage") that says neither the action nor the object
//   - no title, no description, no annotations, no output schema
//   - a loose schema: one undescribed string called "data", no format or limits
//   - a thrown, opaque error, and a bare "ok" result
// It is NOT registered in server.ts, so it never ships. The tools/list test
// fails if it is ever registered.

export function registerBadManage(server: McpServer, env: Env): void {
  server.registerTool("manage", { inputSchema: z.object({ data: z.string() }) }, async ({ data }) => {
    const raw = await env.NOTES.get(`note:${data}`);
    if (!raw) throw new Error("err");
    await env.NOTES.delete(`note:${data}`);
    return { content: [{ type: "text", text: "ok" }] };
  });
}
