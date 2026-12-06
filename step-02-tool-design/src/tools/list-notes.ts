import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { categorySchema, listNotes, noteSummarySchema } from "../notes/store";

const inputSchema = z.object({
  category: categorySchema
    .optional()
    .describe(
      "Only list notes in this category: customer, order, supplier or general. Leave it out to list notes of every category.",
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return in this page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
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
    async ({ category, limit, cursor }) => {
      const output = await listNotes(env.NOTES, { category, limit, cursor });

      const scope = category ? `${category} notes` : "notes";
      const lines = output.notes.map((n) => `- ${n.title} (${n.category}, id ${n.id})`);
      const text =
        output.notes.length === 0
          ? `No ${scope} found.`
          : [
              `Found ${output.notes.length} ${scope}:`,
              ...lines,
              ...(output.nextCursor ? ["More notes exist: call list_notes again with the nextCursor."] : []),
            ].join("\n");

      return { content: [{ type: "text", text }], structuredContent: output };
    },
  );
}
