import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, defaultUserNoteKey, rpc, rpcReply } from "./helpers";

type ListedResource = { uri: string; name: string; title?: string; mimeType?: string };
type ReadResult = { contents: { uri: string; mimeType?: string; text?: string }[]; cacheScope?: string };

const readResource = (uri: string) => rpcReply<ReadResult>("resources/read", { uri }, uri);

async function createNote(title: string, body: string, category = "order") {
  const created = await callTool("create_note", { title, body, category });
  return created.structuredContent?.id as string;
}

describe("notes as resources", () => {
  it("offers the note://{id} template", async () => {
    const { resourceTemplates } = await rpc<{ resourceTemplates: { uriTemplate: string; mimeType?: string }[] }>(
      "resources/templates/list",
      {},
    );
    expect(resourceTemplates).toContainEqual(
      expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }),
    );
  });

  it("lists a new note as a resource and reads its text back", async () => {
    const id = await createNote("Late delivery from Karachi Paper", "Supplier says Tuesday, not Monday.");

    const { resources } = await rpc<{ resources: ListedResource[] }>("resources/list", {});
    expect(resources).toContainEqual(
      expect.objectContaining({ uri: `note://${id}`, name: id, title: "Late delivery from Karachi Paper" }),
    );

    const { result, error } = await readResource(`note://${id}`);
    expect(error).toBeUndefined();
    expect(result?.contents).toHaveLength(1);
    expect(result?.contents[0]).toMatchObject({ uri: `note://${id}`, mimeType: "text/markdown" });
    expect(result?.contents[0]?.text).toContain("# Late delivery from Karachi Paper");
    expect(result?.contents[0]?.text).toContain("Supplier says Tuesday, not Monday.");
    // The user's notes must never land in a shared cache.
    expect(result?.cacheScope).toBe("private");
  });

  it("drops a deleted note from the list", async () => {
    const id = await createNote("Short-lived", "x");
    await callTool("delete_note", { id });

    const { resources } = await rpc<{ resources: ListedResource[] }>("resources/list", {});
    expect(resources.map((r) => r.uri)).not.toContain(`note://${id}`);
  });
});

// The spec: a missing resource is -32602 with data.uri, never empty contents.
describe("resource errors", () => {
  it("answers -32602 for a note that doesn't exist", async () => {
    const uri = "note://order_00000000-0000-4000-8000-000000000000";
    const { result, error } = await readResource(uri);
    expect(result).toBeUndefined();
    expect(error?.code).toBe(-32602);
    expect(error?.data).toEqual({ uri });
  });

  it("answers -32602 for a malformed note ID", async () => {
    const { error } = await readResource("note://42");
    expect(error?.code).toBe(-32602);
    expect(error?.message).toContain("note IDs look like");
  });

  it("reports damaged data as an internal error, without a Zod dump", async () => {
    const id = "general_33333333-3333-4333-8333-333333333333";
    await env.NOTES.put(await defaultUserNoteKey(id), '{"not":"a note"}');
    const { error } = await readResource(`note://${id}`);
    expect(error?.code).toBe(-32603);
    expect(error?.message).toContain("damaged");
    expect(error?.message).not.toContain("invalid_type");
  });
});

// The list-changed notification has no test here on purpose. It needs a
// subscriptions/listen stream held open by one request while another request
// creates a note, and the Vitest pool runs test code in a different request
// context from the Worker, so writing to that stream fails with "Cannot perform
// I/O on behalf of a different request". Under `npm run dev` it works: check it
// by hand with the two curl commands in NOTES.md.
