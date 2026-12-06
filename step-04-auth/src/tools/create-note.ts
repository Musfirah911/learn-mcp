import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { BODY_MAX, TITLE_MAX, categorySchema, createNote, noteSchema } from "../notes/store";
import { withStorage } from "./errors";

// The messages below are what the model sees when a call breaks the schema, so
// each one says how to fix the call, not only what was wrong.
const inputSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "title is empty: give the note a short title.")
    .max(TITLE_MAX, `title is longer than ${TITLE_MAX} characters: shorten it and put the detail in body.`)
    .describe(`A short title for the note, up to ${TITLE_MAX} characters, for example "Call back Hamid Traders about late order".`),
  body: z
    .string()
    .trim()
    .min(1, "body is empty: give the note's text.")
    .max(BODY_MAX, `body is longer than ${BODY_MAX} characters: shorten it, or split it into several notes.`)
    .describe(`The note's full text, up to ${BODY_MAX} characters, in the user's own words.`),
  category: z
    .enum(categorySchema.options, {
      error: `category must be one of ${categorySchema.options.join(", ")}. Use general if none fits.`,
    })
    .default("general")
    .describe(
      "What the note is about: customer, order or supplier. Use general if it fits none of them. Defaults to general.",
    ),
});
const outputSchema = noteSchema;

export function registerCreateNote(server: McpServer, env: Env, notesChanged: () => void): void {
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
    async ({ title, body, category }, ctx) => {
      const owner = requireIdentity(ctx); // from the verified token, never from arguments
      // Not idempotent, so a blind retry could save the note twice: the error
      // tells the model to check first.
      const note = await withStorage(
        "create_note",
        "The note may or may not have been saved: call list_notes to check before trying again, so it isn't saved twice.",
        () => createNote(env.NOTES, owner, { title, body, category }),
      );
      if ("isError" in note) return note;

      // A new note is a new resource: tell listening clients to re-list.
      notesChanged();

      return {
        // Include the ID, so the model can refer to this note in later calls.
        content: [{ type: "text", text: `Saved note "${note.title}" (${note.category}) with ID ${note.id}.` }],
        structuredContent: note,
      };
    },
  );
}
