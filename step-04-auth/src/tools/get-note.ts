import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { getNote, noteIdSchema, noteSchema } from "../notes/store";
import { toolError, withStorage } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });
const outputSchema = noteSchema;

export function registerGetNote(server: McpServer, env: Env): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Returns one saved note in full: its title, full text, category and creation time. Use it when the user wants to read, quote or check what a particular note says and you have its ID. If you don't have the ID, find it first with list_notes.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true, // changes nothing
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      const owner = requireIdentity(ctx); // from the verified token, never from arguments
      const lookup = await withStorage("get_note", "Try again in a moment.", () => getNote(env.NOTES, owner, id));
      if ("isError" in lookup) return lookup;

      // Clear, recoverable errors: each says what happened and what to do next.
      if (lookup.status === "missing") {
        return toolError(
          `No note has the ID "${id}". It may have been deleted, or the ID may be mistyped. Call list_notes to see the notes that exist and their IDs.`,
        );
      }
      if (lookup.status === "unreadable") {
        return toolError(
          `The note "${id}" exists but its stored data is damaged, so it can't be shown. Tell the user; if they no longer need it, it can be removed with delete_note.`,
        );
      }

      const note = lookup.note;
      return {
        content: [{ type: "text", text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
