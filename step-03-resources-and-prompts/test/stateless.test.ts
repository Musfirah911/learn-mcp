import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

// Every 2026-07-28 request describes itself: no initialize, no session.
const PROTOCOL_VERSION = "2026-07-28";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

type ListedTool = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

let nextId = 1;

/**
 * Sends one JSON-RPC request to the Worker's own fetch handler and returns its
 * result. `name` is the tool name, for tools/call only.
 */
async function rpc<T>(method: string, params: Record<string, unknown>, name?: string): Promise<T> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Calling the Worker directly skips the network, so nothing adds a Host
      // header. The handler requires one (it blocks DNS-rebinding attacks), so
      // send it the way a real client on localhost would.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      // The transport checks these headers against the body.
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "0" },
        },
      },
    }),
  });

  // On failure, show the body: it says why the server refused the request.
  if (response.status !== 200) {
    throw new Error(`Expected 200, got ${response.status}: ${await response.text()}`);
  }
  const body = (await response.json()) as { result?: T; error?: unknown };
  if (!body.result) throw new Error(`Expected a result, got ${JSON.stringify(body)}`);
  return body.result;
}

const callTool = (name: string, args: Record<string, unknown>) =>
  rpc<ToolResult>("tools/call", { name, arguments: args }, name);

// What hosts read before any call: the annotations drive their permission
// prompts, so a wrong hint is a safety bug, not a cosmetic one.
describe("tool list", () => {
  it("lists exactly the four notes tools, each with a title, output schema and correct hints", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list", {});
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(Object.keys(byName).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);

    for (const tool of tools) {
      expect(tool.title, `${tool.name} title`).toBeTruthy();
      expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
    }

    for (const name of ["list_notes", "get_note"]) {
      expect(byName[name]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(byName.create_note?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(byName.delete_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

// Each call below is a separate request with a freshly built server, so a note
// can only survive from one call to the next if it is stored in KV.
describe("notes in KV", () => {
  it("creates, lists, reads and deletes a note across separate requests", async () => {
    const created = await callTool("create_note", {
      title: "Call back Hamid Traders",
      body: "They asked for a new price list before Friday.",
      category: "customer",
    });
    expect(created.isError).not.toBe(true);
    const id = created.structuredContent?.id as string;
    expect(id).toMatch(/^customer_/);
    expect(created.content[0]?.text).toContain(id);

    const listed = await callTool("list_notes", { category: "customer" });
    const notes = listed.structuredContent?.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toContain(id);

    // The category filter works: an order list doesn't include a customer note.
    const orders = await callTool("list_notes", { category: "order" });
    expect((orders.structuredContent?.notes as { id: string }[]).map((n) => n.id)).not.toContain(id);

    const read = await callTool("get_note", { id });
    expect(read.structuredContent?.body).toBe("They asked for a new price list before Friday.");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.isError).not.toBe(true);

    // Gone, and the error tells the model how to recover.
    const missing = await callTool("get_note", { id });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("list_notes");
  });

  it("keeps 20 concurrent creates apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Order note ${i + 1}`);

    // Fire all 20 at once, so any state shared between requests would show up.
    const replies = await Promise.all(
      titles.map((title) => callTool("create_note", { title, body: `Body of ${title}.`, category: "order" })),
    );

    const ids = replies.map((r) => r.structuredContent?.id as string);
    expect(new Set(ids).size).toBe(20);
    // Each note holds its own call's title, no other caller's.
    for (const [i, id] of ids.entries()) {
      const read = await callTool("get_note", { id });
      expect(read.structuredContent?.title).toBe(titles[i]);
    }
  });

});

// Every failure must come back as an isError result whose text says what to do
// next, never a thrown error or an internal dump.
describe("errors the model can act on", () => {
  const text = (r: ToolResult) => r.content[0]?.text ?? "";

  it("explains how to fix input that breaks the schema", async () => {
    const reply = await callTool("create_note", { title: "", body: "x", category: "invoice" });
    expect(reply.isError).toBe(true);
    expect(text(reply)).toContain("give the note a short title");
    expect(text(reply)).toContain("Use general if none fits");

    const tooMany = await callTool("list_notes", { limit: 500 });
    expect(tooMany.isError).toBe(true);
    expect(text(tooMany)).toContain("use cursor");

    const badId = await callTool("get_note", { id: "note 42" });
    expect(badId.isError).toBe(true);
    expect(text(badId)).toContain("get them from list_notes");
  });

  it("points to list_notes when a note doesn't exist", async () => {
    const id = "supplier_00000000-0000-4000-8000-000000000000";
    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(tool, { id });
      expect(reply.isError).toBe(true);
      expect(text(reply)).toContain("list_notes");
    }
  });

  it("reports a damaged note clearly, and can still delete it", async () => {
    const id = "general_11111111-1111-4111-8111-111111111111";
    await env.NOTES.put(`note:${id}`, '{"not":"a note"}');

    const read = await callTool("get_note", { id });
    expect(read.isError).toBe(true);
    expect(text(read)).toContain("damaged");
    expect(text(read)).not.toContain("invalid_type"); // no raw Zod dump

    const deleted = await callTool("delete_note", { id });
    expect(deleted.isError).not.toBe(true);
    expect(deleted.structuredContent).toEqual({ id, title: null });
    expect(await env.NOTES.get(`note:${id}`)).toBeNull();
  });

  it("hides a storage outage's internal error and says what to do", async () => {
    // Simulate KV failing. The test and the Worker share the same env object.
    const getSpy = vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV GET failed: 500 internal"));
    const putSpy = vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("KV PUT failed: 500 internal"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {}); // keep test output quiet
    try {
      const read = await callTool("get_note", { id: "order_22222222-2222-4222-8222-222222222222" });
      expect(read.isError).toBe(true);
      expect(text(read)).toContain("Try again");
      expect(text(read)).not.toContain("500 internal");

      // create_note isn't idempotent, so it must say to check before retrying.
      const create = await callTool("create_note", { title: "Outage", body: "x" });
      expect(create.isError).toBe(true);
      expect(text(create)).toContain("list_notes to check");
      expect(errSpy).toHaveBeenCalled(); // the real error is logged for us
    } finally {
      getSpy.mockRestore();
      putSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("doesn't claim there are no notes when a cursor leads nowhere", async () => {
    await callTool("create_note", { title: "Cursor check", body: "x" });
    const reply = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    // Local KV returns an empty page; production KV may reject the cursor.
    // Either way the model is told to start again without a cursor.
    expect(text(reply)).toContain("without cursor");
    expect(text(reply)).not.toBe("No notes found.");
  });
});
