import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request describes itself: no initialize, no session.
const PROTOCOL_VERSION = "2026-07-28";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

let nextId = 1;

/** Sends one tools/call request to the Worker's own fetch handler. */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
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
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: {
        name,
        arguments: args,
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
  const body = (await response.json()) as { result?: ToolResult; error?: unknown };
  if (!body.result) throw new Error(`Expected a result, got ${JSON.stringify(body)}`);
  return body.result;
}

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

  it("rejects input that breaks the schema", async () => {
    const reply = await callTool("create_note", { title: "", body: "x", category: "invoice" });
    expect(reply.isError).toBe(true);
  });
});
