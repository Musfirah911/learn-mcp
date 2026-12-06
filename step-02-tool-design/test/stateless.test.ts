import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request describes itself: no initialize, no session.
const PROTOCOL_VERSION = "2026-07-28";

/** Sends one tools/call request to the Worker's own fetch handler. */
async function callTool(name: string, args: Record<string, unknown>, id: number) {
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
      id,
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
  return (await response.json()) as {
    id: number;
    result: {
      isError?: boolean;
      content: { type: string; text: string }[];
      structuredContent: { greeting: string };
    };
  };
}

// What this proves: concurrent replies stay separate. What it doesn't: that the
// McpServer is built per request. With a server shared at module level it still
// passes, because greet keeps nothing on the server (checked by hand in step 1).
describe("concurrent requests", () => {
  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so any state shared between requests would show up.
    const replies = await Promise.all(names.map((name, i) => callTool("greet", { name }, i + 1)));

    replies.forEach((reply, i) => {
      const name = names[i]!;
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).not.toBe(true);
      // Both the text and the structured result must carry this call's own name.
      expect(reply.result.content[0]?.text).toContain(`Hello, ${name}!`);
      expect(reply.result.structuredContent.greeting).toContain(`Hello, ${name}!`);
      // And no other caller's name may leak in. ("Customer 1" is a prefix of
      // "Customer 10", so compare with the trailing "!".)
      for (const other of names) {
        if (other !== name) {
          expect(reply.result.structuredContent.greeting).not.toContain(`${other}!`);
        }
      }
    });
  });
});
