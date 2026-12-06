import { type McpServer, completable } from "@modelcontextprotocol/server";
import * as z from "zod";
import { NOTE_CATEGORIES, categorySchema } from "../notes/store";

// A prompt is picked by the user (for example from a slash-command menu), not
// by the model. The server only writes the message; the model then does the
// work with the notes tools and resources. So this handler reads no data and
// changes nothing: it just builds text.

const argsSchema = z.object({
  // "tag" is the note's category: notes have no free-form tags.
  // completable() goes inside .optional(): the SDK unwraps optional first and
  // looks for the autocomplete on the inner schema.
  tag: completable(
    categorySchema.describe(
      "Only summarize notes in this category: customer, order, supplier or general. Leave empty for all notes.",
    ),
    // Offer the categories as the user types, e.g. "su" → supplier.
    (value) => NOTE_CATEGORIES.filter((category) => category.startsWith(value)),
  ).optional(),
});

export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize this week's notes",
      description:
        "Asks for a short summary of the notes saved in the last 7 days, grouped by category, with a list of follow-ups. Optionally only one category: customer, order, supplier or general.",
      argsSchema,
    },
    ({ tag }) => {
      const scope = tag ? `${tag} notes` : "notes";
      const listCall = tag ? `list_notes with category: "${tag}"` : "list_notes with no category";

      const text = [
        `Summarize my ${scope} from the last 7 days.`,
        "",
        "How to do it:",
        `1. Call ${listCall}. If it returns a nextCursor, call it again with that cursor, and keep going until a page holds only notes older than 7 days or there is no nextCursor. Notes are sorted newest first within each page only, so check every page's createdAt dates. Use each note's createdAt (UTC) against today's date to decide what is within 7 days.`,
        "2. For each note from the last 7 days, read its full text with get_note. If I have attached a note as a resource (note://<id>), you may read it from there instead.",
        `3. Write a short summary${tag ? "" : " grouped by category (customer, order, supplier, general)"}: a few bullets per group, in plain language. Then add a "Follow-ups" list of anything someone needs to do, each with the note ID it came from.`,
        `4. If there are no ${scope} from the last 7 days, say so plainly. Never invent notes or details that aren't in them.`,
        "",
        "Only read notes: don't create or delete any while doing this.",
      ].join("\n");

      return {
        description: tag ? `Summary of this week's ${tag} notes` : "Summary of this week's notes",
        messages: [{ role: "user" as const, content: { type: "text" as const, text } }],
      };
    },
  );
}
