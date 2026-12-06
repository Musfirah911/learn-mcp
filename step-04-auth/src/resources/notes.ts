import { type McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { requireCurrentIdentity, requireIdentity } from "../auth/identity";
import { getNote, listNotes, noteIdSchema, noteIdsStartingWith } from "../notes/store";

// Notes as resources: the same notes the tools reach, but here the host app or
// the user chooses which ones to attach to the chat. The model never "calls" a
// resource, so the wording below is for the person browsing, not for the model.

const MIME_TYPE = "text/markdown";

/** How many notes resources/list shows. list_notes is the paginated way to see more. */
const LIST_LIMIT = 100;

/** The resource URI of a note, e.g. note://order_3f9c… */
export const noteUri = (id: string) => `note://${id}`;

export function registerNoteResources(server: McpServer, env: Env): void {
  const template = new ResourceTemplate("note://{id}", {
    // resources/list: one entry per note, from one KV page. KV lists keys in ID
    // order, so past LIST_LIMIT notes this is the first page by ID, not the
    // newest notes; listNotes sorts only within the page.
    // Only the caller's own notes, from the verified token.
    list: async (ctx) => {
      const owner = requireIdentity(ctx);
      const { notes } = await readOrFail("list the notes", () => listNotes(env.NOTES, owner, { limit: LIST_LIMIT }));
      return {
        resources: notes.map((note) => ({
          uri: noteUri(note.id),
          name: note.id,
          title: note.title,
          description: `${note.category} note, created ${note.createdAt}`,
          mimeType: MIME_TYPE,
          annotations: { lastModified: note.createdAt },
        })),
      };
    },
    // Lets a client autocomplete the {id} part as the user types. This callback
    // gets no request context, so it reads the identity the guard stored for
    // this request: otherwise it could suggest other users' note IDs.
    complete: {
      id: async (value) => {
        const owner = requireCurrentIdentity();
        return readOrFail("look up note IDs", () => noteIdsStartingWith(env.NOTES, owner, value, 20));
      },
    },
  });

  server.registerResource(
    "note",
    template,
    {
      title: "Saved note",
      description: "One saved note: its title, category, creation time and full text, as markdown.",
      mimeType: MIME_TYPE,
      // Notes are the user's own data (per user from step 4), so only the
      // requesting client may cache them, and only for no time at all.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, { id }, ctx) => {
      const owner = requireIdentity(ctx);
      // The template matches any text after note://, so check the ID ourselves.
      // A malformed ID can't name a note, so it is "not found" too.
      const parsed = noteIdSchema.safeParse(id);
      if (!parsed.success) {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}: note IDs look like "order_3f9c2a1e-…". List the resources, or call list_notes, to get real IDs.`);
      }

      const lookup = await readOrFail("read the note", () => getNote(env.NOTES, owner, parsed.data));
      // The spec forbids an empty contents array for a missing resource: say so.
      if (lookup.status === "missing") {
        throw new ResourceNotFoundError(uri.href, `No note at ${uri.href}. It may have been deleted; list the resources again for current notes.`);
      }
      if (lookup.status === "unreadable") {
        throw new ProtocolError(ProtocolErrorCode.InternalError, `The note at ${uri.href} exists but its stored data is damaged, so it can't be shown.`);
      }

      const note = lookup.note;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MIME_TYPE,
            text: `# ${note.title}\n\n${note.category} · ${note.createdAt}\n\n${note.body}`,
          },
        ],
      };
    },
  );
}

/**
 * Runs a KV call; on failure logs the real error for us and returns a short,
 * safe -32603 to the client instead of the internal error text.
 */
async function readOrFail<T>(what: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    console.error(JSON.stringify({ resource: "note", event: "storage_error", message: String(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, `The notes store couldn't be reached, so the server couldn't ${what}. Try again in a moment.`);
  }
}
