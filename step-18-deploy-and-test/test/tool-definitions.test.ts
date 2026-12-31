// What a client sees of the server: tools/list, and each ui:// widget's listing and _meta (not its HTML).
// evals/tools.json must be exactly that; the release gate compares it with step 17's, evals/tools.step17.json.
// After a change on purpose: npx vitest run --config vitest.fast.config.ts test/tool-definitions.test.ts -u
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";

async function ask<T>(method: string, params: Record<string, unknown> = {}, name?: string): Promise<T> {
  const handler = createMcpHandler(() => createServer(), { route: "/mcp" });
  const response = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "tool-definitions", version: "0" },
          },
        },
      }),
    }),
  );
  return ((await response.json()) as { result: T }).result;
}

describe("tool definitions", () => {
  it("are the ones recorded in evals/tools.json", async () => {
    const { tools } = await ask<{ tools: { name: string }[] }>("tools/list");
    const { resources } = await ask<{ resources: { uri: string }[] }>("resources/list");
    const widgets = [];
    for (const resource of resources.filter((r) => r.uri.startsWith("ui://"))) {
      const { contents } = await ask<{ contents: { mimeType: string; _meta?: unknown }[] }>("resources/read", { uri: resource.uri }, resource.uri);
      widgets.push({ ...resource, contents: contents.map(({ mimeType, _meta }) => ({ mimeType, _meta })) });
    }
    expect(tools.length).toBeGreaterThan(20);
    expect(widgets.length).toBe(4);
    await expect(`${JSON.stringify({ tools, widgets }, null, 2)}\n`).toMatchFileSnapshot("../evals/tools.json");
  });
});
