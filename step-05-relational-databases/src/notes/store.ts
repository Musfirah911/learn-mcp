import * as z from "zod";

// All note reads and writes go through this file, so the tools never touch KV
// keys or JSON themselves.
//
// Why KV and not a variable in memory: Cloudflare runs many copies of this
// Worker in many locations and can start or stop any of them at any moment.
// A note kept in one copy's memory is invisible to the copy that answers the
// next call, and lost when that copy is recycled. KV is one store every copy
// reads. It is eventually consistent: a write can take up to a minute to show
// up in other locations, which is fine for notes.

/** What a note is about. Part of the note's ID, so list_notes can filter by it. */
export const NOTE_CATEGORIES = ["customer", "order", "supplier", "general"] as const;
export const categorySchema = z.enum(NOTE_CATEGORIES);
export type NoteCategory = z.infer<typeof categorySchema>;

/** A note ID: its category, an underscore and a random UUID, e.g. "order_3f9c…". */
export const noteIdSchema = z
  .string()
  .trim()
  .regex(
    /^(customer|order|supplier|general)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    "Not a note ID. Note IDs look like \"order_3f9c2a1e-…\"; get them from list_notes or create_note.",
  )
  .describe(
    "The note's ID, exactly as list_notes or create_note returned it, for example \"order_3f9c2a1e-8b4d-4c1a-9e2f-6a7b8c9d0e1f\".",
  );

export const TITLE_MAX = 120;
export const BODY_MAX = 4000;

/** The full note, as stored in KV and returned by get_note and create_note. */
export const noteSchema = z.object({
  id: noteIdSchema,
  title: z.string().min(1).max(TITLE_MAX).describe("The note's short title."),
  body: z.string().min(1).max(BODY_MAX).describe("The note's full text."),
  category: categorySchema.describe("What the note is about."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 timestamp in UTC."),
});
export type Note = z.infer<typeof noteSchema>;

/** A note without its body: what list_notes returns, kept small for the model's context. */
export const noteSummarySchema = noteSchema.omit({ body: true });
export type NoteSummary = z.infer<typeof noteSummarySchema>;

/**
 * Whose notes these are: the company and user from the verified token (see
 * src/auth/identity.ts), never from a tool argument.
 */
export type NoteOwner = { orgId: string; userId: string };

/**
 * Every note key starts with its owner: org:<orgId>:user:<userId>:note:<noteId>.
 * Every read, write, delete and list below builds its key from this prefix,
 * and lists only this prefix, so one user's calls can never reach another
 * user's notes, even with a guessed note ID.
 *
 * The company comes first, so all of a company's data shares one prefix too.
 */
export function ownerPrefix(owner: NoteOwner): string {
  // ":" separates the parts. An ID containing one could make two owners'
  // prefixes overlap, so refuse it outright (Better Auth's IDs never have one).
  for (const part of [owner.orgId, owner.userId]) {
    if (!part || part.includes(":")) throw new Error("Invalid owner ID for a note key.");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}
const keyFor = (owner: NoteOwner, id: string) => `${ownerPrefix(owner)}${id}`;

export async function createNote(
  kv: KVNamespace,
  owner: NoteOwner,
  input: { title: string; body: string; category: NoteCategory },
): Promise<Note> {
  const note: Note = {
    id: `${input.category}_${crypto.randomUUID()}`,
    title: input.title,
    body: input.body,
    category: input.category,
    createdAt: new Date().toISOString(),
  };
  // The summary goes in the key's metadata too, so listing needs one KV call,
  // not one read per note. (KV metadata is capped at 1,024 bytes; a 120-character
  // title fits easily.)
  const summary: NoteSummary = noteSummarySchema.parse(note);
  await kv.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

/**
 * The result of looking a note up. "unreadable" means the key exists but its
 * value doesn't match the note schema (written by an older version, or by hand),
 * which the tools report differently from a note that isn't there at all.
 */
export type NoteLookup =
  | { status: "found"; note: Note }
  | { status: "missing" }
  | { status: "unreadable" };

export async function getNote(kv: KVNamespace, owner: NoteOwner, id: string): Promise<NoteLookup> {
  // Another user's note isn't "forbidden", it is simply not under this key:
  // the answer is the same "missing" as for an ID that never existed, so the
  // tools don't even reveal that the other note exists.
  const raw = await kv.get(keyFor(owner, id), "text");
  if (raw === null) return { status: "missing" };
  // Check what came out of storage too: it is data from outside this request.
  // safeParse, not parse, so bad data becomes a status rather than a thrown dump.
  try {
    const parsed = noteSchema.safeParse(JSON.parse(raw));
    return parsed.success ? { status: "found", note: parsed.data } : { status: "unreadable" };
  } catch {
    return { status: "unreadable" }; // not even valid JSON
  }
}

/**
 * Deletes the note. An unreadable note is still deleted, so bad data can always
 * be cleaned up; its title is then unknown (null).
 */
export async function deleteNote(
  kv: KVNamespace,
  owner: NoteOwner,
  id: string,
): Promise<{ status: "deleted"; title: string | null } | { status: "missing" }> {
  const lookup = await getNote(kv, owner, id);
  if (lookup.status === "missing") return { status: "missing" };
  await kv.delete(keyFor(owner, id));
  return { status: "deleted", title: lookup.status === "found" ? lookup.note.title : null };
}

export async function listNotes(
  kv: KVNamespace,
  owner: NoteOwner,
  options: { category?: NoteCategory | undefined; limit: number; cursor?: string | undefined },
): Promise<{ notes: NoteSummary[]; nextCursor: string | null }> {
  // Only this owner's prefix is ever listed. The category starts the note ID,
  // so adding it to the prefix filters by category in KV itself. (A cursor
  // can't escape the prefix: KV continues the same prefix-bounded listing.)
  const base = ownerPrefix(owner);
  const prefix = options.category ? `${base}${options.category}_` : base;
  const page = await kv.list<NoteSummary>({
    prefix,
    limit: options.limit,
    ...(options.cursor ? { cursor: options.cursor } : {}),
  });

  // Skip any key whose metadata doesn't parse, rather than fail the whole list.
  const notes = page.keys.flatMap((key) => {
    const parsed = noteSummarySchema.safeParse(key.metadata);
    return parsed.success ? [parsed.data] : [];
  });
  // KV lists keys alphabetically (by ID); show the newest of this page first.
  notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return { notes, nextCursor: page.list_complete ? null : page.cursor };
}

/**
 * Up to `limit` note IDs that start with `start`, for autocompleting a
 * note://{id} URI. IDs start with the category, so "ord" finds order notes.
 */
export async function noteIdsStartingWith(
  kv: KVNamespace,
  owner: NoteOwner,
  start: string,
  limit: number,
): Promise<string[]> {
  const base = ownerPrefix(owner);
  const page = await kv.list({ prefix: `${base}${start}`, limit });
  return page.keys.map((key) => key.name.slice(base.length));
}
