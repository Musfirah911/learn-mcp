import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { getNote, noteIdSchema, noteSchema } from "../notes/store";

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
    async ({ id }) => {
      const note = await getNote(env.NOTES, id);

      // A clear, recoverable error: it tells the model how to find a valid ID.
      if (note === null) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note has the ID "${id}". It may have been deleted. Call list_notes to see the notes that exist and their IDs.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}` }],
        structuredContent: note,
      };
    },
  );
}
