import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { BODY_MAX, TITLE_MAX, categorySchema, createNote, noteSchema } from "../notes/store";

const inputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1)
    .max(TITLE_MAX)
    .describe(`A short title for the note, up to ${TITLE_MAX} characters, for example "Call back Hamid Traders about late order".`),
  body: z
    .string()
    .trim()
    .min(1)
    .max(BODY_MAX)
    .describe(`The note's full text, up to ${BODY_MAX} characters, in the user's own words.`),
  category: categorySchema
    .default("general")
    .describe(
      "What the note is about: customer, order or supplier. Use general if it fits none of them. Defaults to general.",
    ),
});
const outputSchema = noteSchema;

export function registerCreateNote(server: McpServer, env: Env): void {
  server.registerTool(
    "create_note",
    {
      title: "Save a note",
      description:
        "Saves a new note with a title, text and category (customer, order, supplier or general), and returns it with its new ID. Use it when the user asks you to note down, write down, save or remember something. Each call creates a separate note; it does not change existing notes.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false, // adds a note
        destructiveHint: false, // never changes or removes an existing note
        idempotentHint: false, // calling it twice saves two notes
        openWorldHint: false,
      },
    },
    async ({ title, body, category }) => {
      const note = await createNote(env.NOTES, { title, body, category });
      return {
        // Include the ID, so the model can refer to this note in later calls.
        content: [{ type: "text", text: `Saved note "${note.title}" (${note.category}) with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
