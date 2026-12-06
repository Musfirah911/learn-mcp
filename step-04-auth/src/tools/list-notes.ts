import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { categorySchema, listNotes, noteSummarySchema } from "../notes/store";
import { storageError, toolError } from "./errors";

const inputSchema = z.object({
  category: z
    .enum(categorySchema.options, {
      error: `category must be one of ${categorySchema.options.join(", ")}, or left out to list every category.`,
    })
    .optional()
    .describe(
      "Only list notes in this category: customer, order, supplier or general. Leave it out to list notes of every category.",
    ),
  limit: z
    .number()
    .int("limit must be a whole number.")
    .min(1, "limit must be at least 1.")
    .max(50, "limit can be at most 50: use cursor to get further pages.")
    .default(20)
    .describe("How many notes to return in this page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024, "cursor is too long to be a real cursor: copy nextCursor exactly, or leave cursor out.")
    .optional()
    .describe(
      "The nextCursor value from a previous list_notes call, to get the next page. Leave it out for the first page.",
    ),
});

const outputSchema = z.object({
  notes: z
    .array(noteSummarySchema)
    .describe("The notes in this page, newest first, without their full text."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page, or null when there are no more notes."),
});

export function registerListNotes(server: McpServer, env: Env): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the saved notes about customers, orders and suppliers, with each note's ID, title, category and creation time, but not its full text. Use it when the user asks what notes they have, wants to find a note, or refers to a note without giving its ID. To read one note's full text, call get_note with an ID from this list.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true, // changes nothing
        destructiveHint: false,
        idempotentHint: true, // the same call gives the same page, until notes change
        openWorldHint: false, // reads only this server's own store
      },
    },
    async ({ category, limit, cursor }, ctx) => {
      const owner = requireIdentity(ctx); // from the verified token, never from arguments
      let output;
      try {
        output = await listNotes(env.NOTES, owner, { category, limit, cursor });
      } catch (error) {
        // KV rejects a cursor it didn't issue or that has expired. Without a
        // cursor, a failure here can only be the store itself.
        if (cursor) {
          console.error(JSON.stringify({ tool: "list_notes", event: "bad_cursor", message: String(error) }));
          return toolError(
            "That cursor wasn't accepted: it may be mistyped or expired. Call list_notes again without cursor to start from the first page.",
          );
        }
        return storageError("list_notes", error, "Try again in a moment.");
      }

      const scope = category ? `${category} notes` : "notes";
      let text: string;
      if (output.notes.length > 0) {
        const lines = output.notes.map((n) => `- ${n.title} (${n.category}, id ${n.id})`);
        text = [
          `Found ${output.notes.length} ${scope}:`,
          ...lines,
          ...(output.nextCursor ? ["More notes exist: call list_notes again with the nextCursor."] : []),
        ].join("\n");
      } else if (cursor) {
        // Don't claim there are no notes at all: only this page is empty. (A
        // made-up cursor can also land here, since local KV doesn't reject it.)
        text = `No more ${scope} after this cursor. To list from the start, call list_notes without cursor.`;
      } else {
        text = `No ${scope} found.${category ? " Leave category out to list every category." : ""}`;
      }

      return { content: [{ type: "text", text }], structuredContent: output };
    },
  );
}
