import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import cases from "../evals/cases.json";
import { type Case, type Tool, argsMatch, checkCases, scoreCall } from "../evals/check";
import seedSql from "../db/migrations/0001_staging_flat_sales.sql?raw";
import { createServer } from "../src/server";

// The dry run (`npm run evals -- --dry-run`): the 30 cases against the server's real tools/list, with no
// Claude API call. tools/list runs no tool, so it needs no sign-in and no database.
async function listTools(): Promise<Tool[]> {
  const handler = createMcpHandler(() => createServer(), { route: "/mcp" });
  const response = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "eval-dry-run", version: "0" },
          },
        },
      }),
    }),
  );
  return ((await response.json()) as { result: { tools: Tool[] } }).result.tools;
}

describe("eval cases", () => {
  it("match the server's real tool definitions and the seed data", async () => {
    const tools = await listTools();
    expect(checkCases(cases as unknown as Case[], tools, seedSql)).toEqual([]);
  });

  it("score a call by tool and key arguments", () => {
    const first = cases[0] as unknown as Case;
    expect(scoreCall(first, { tool: first.tool!, args: { ...first.args, limit: 12 } })).toEqual({ toolRight: true, argsRight: true });
    expect(scoreCall(first, { tool: "list_orders", args: {} })).toEqual({ toolRight: false, argsRight: false });
    expect(scoreCall(first, undefined).toolRight).toBe(false);
    expect(argsMatch({ customer: "al-noor" }, { customer: "Al-Noor Traders" })).toBe(true);
  });
});
