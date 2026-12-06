import { exports } from "cloudflare:workers";

// Every 2026-07-28 request describes itself: no initialize, no session.
export const PROTOCOL_VERSION = "2026-07-28";

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export type RpcError = { code: number; message: string; data?: unknown };

let nextId = 1;

/**
 * Sends one JSON-RPC request to the Worker's own fetch handler and returns the
 * whole reply, result or error. `name` goes in the Mcp-Name header: the tool
 * name for tools/call, the URI for resources/read, the prompt for prompts/get.
 */
export async function rpcReply<T>(
  method: string,
  params: Record<string, unknown>,
  name?: string,
): Promise<{ result?: T; error?: RpcError }> {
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
  return (await response.json()) as { result?: T; error?: RpcError };
}

/** Like rpcReply, but returns only the result and fails the test on an error. */
export async function rpc<T>(method: string, params: Record<string, unknown>, name?: string): Promise<T> {
  const body = await rpcReply<T>(method, params, name);
  if (!body.result) throw new Error(`Expected a result, got ${JSON.stringify(body)}`);
  return body.result;
}

export const callTool = (name: string, args: Record<string, unknown>) =>
  rpc<ToolResult>("tools/call", { name, arguments: args }, name);
