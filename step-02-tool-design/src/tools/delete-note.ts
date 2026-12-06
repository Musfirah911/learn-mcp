import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { deleteNote, noteIdSchema } from "../notes/store";

const inputSchema = z.object({ id: noteIdSchema });
const outputSchema = z.object({
  id: z.string().describe("The ID of the note that was deleted."),
  title: z.string().describe("The title of the note that was deleted."),
});

export function registerDeleteNote(server: McpServer, env: Env): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one saved note by its ID. It cannot be undone. Use it only when the user asks to delete or remove a specific note. If you don't have the note's ID, find it first with list_notes.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // removes data for good, so hosts can ask the user first
        idempotentHint: true, // deleting the same note again changes nothing more
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const deleted = await deleteNote(env.NOTES, id);

      if (deleted === null) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note has the ID "${id}", so nothing was deleted. It may already be gone. Call list_notes to see the notes that exist.`,
            },
          ],
        };
      }

      const output = { id: deleted.id, title: deleted.title };
      return {
        content: [{ type: "text", text: `Deleted note "${deleted.title}" (ID ${deleted.id}).` }],
        structuredContent: output,
      };
    },
  );
}
