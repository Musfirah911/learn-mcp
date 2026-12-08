import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { deleteNote, noteIdSchema } from "../notes/store";
import { toolError, withStorage } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });
const outputSchema = z.object({
  id: z.string().describe("The ID of the note that was deleted."),
  title: z
    .string()
    .nullable()
    .describe("The title of the note that was deleted, or null if its stored data was damaged."),
});

export function registerDeleteNote(server: McpServer, env: Env, notesChanged: () => void): void {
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
    async ({ id }, ctx) => {
      const owner = requireIdentity(ctx); // from the verified token, never from arguments
      const result = await withStorage(
        "delete_note",
        "The note may or may not have been deleted: call get_note with this ID to check before trying again.",
        () => deleteNote(env.NOTES, owner, id),
      );
      if ("isError" in result) return result;

      if (result.status === "missing") {
        return toolError(
          `No note has the ID "${id}", so nothing was deleted. It may already be gone, or the ID may be mistyped. Call list_notes to see the notes that exist.`,
        );
      }

      // Only a real deletion changes the resource list; a missing note didn't.
      notesChanged();

      const output = { id, title: result.title };
      const what = result.title === null ? `the damaged note ${id}` : `note "${result.title}" (ID ${id})`;
      return {
        content: [{ type: "text", text: `Deleted ${what}.` }],
        structuredContent: output,
      };
    },
  );
}
