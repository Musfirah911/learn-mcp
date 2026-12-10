import { describe, expect, it } from "vitest";
import { callTool, postRpc, rpc } from "./helpers";

// JSON-RPC's standard code for a method the server doesn't serve.
const METHOD_NOT_FOUND = -32601;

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

// What hosts read before any call: the annotations drive their permission
// prompts, so a wrong hint is a safety bug, not a cosmetic one.
describe("tool list", () => {
  it("lists the admin tool and the sales tools, each with a title, output schema and the right hints", async () => {
    const { tools } = await rpc<{ tools: ListedTool[] }>("tools/list", {});
    expect(tools.map((t) => t.name)).toEqual([
      "list_company_members",
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "create_order",
      "list_my_companies",
      "get_company_settings",
      "update_company_settings",
      "invite_member",
      "remove_member",
    ]);

    // The writes and their hints; every other tool only reads.
    const writes: Record<string, NonNullable<ListedTool["annotations"]>> = {
      // Adds an order, never changes or deletes one; twice makes two orders.
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Overwrites the old values; the same call twice leaves the same settings.
      update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Adds a pending invitation; a repeat returns the same one.
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Takes away someone's access; removing them again changes nothing more.
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    };

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      const expected = writes[tool.name] ?? { readOnlyHint: true, destructiveHint: false };
      expect(tool.annotations, tool.name).toMatchObject(expected);
    }
  });

  it("no longer offers the notes resources or prompt", async () => {
    // With no resources or prompts registered, the server doesn't serve those
    // methods at all: JSON-RPC "Method not found". The error code is the
    // contract, so the HTTP status isn't pinned here.
    for (const method of ["resources/list", "prompts/list"]) {
      const { body } = await postRpc(method, {});
      expect(body.result, method).toBeUndefined();
      expect(body.error?.code, method).toBe(METHOD_NOT_FOUND);
    }
  });

  it("advertises tools but no resources or prompts in its capabilities", async () => {
    // server/discover replaces the initialize handshake in 2026-07-28: it is
    // where a client reads what this server offers.
    const { capabilities } = await rpc<{ capabilities: Record<string, unknown> }>("server/discover", {});
    expect(capabilities.tools).toBeDefined();
    expect(capabilities.resources).toBeUndefined();
    expect(capabilities.prompts).toBeUndefined();
  });
});

// Each call is a separate request with a freshly built server, so nothing a
// request leaves behind in memory can leak into another one.
describe("stateless requests", () => {
  it("answers 20 concurrent calls, each with the caller's own result", async () => {
    const replies = await Promise.all(Array.from({ length: 20 }, () => callTool("list_company_members", {})));
    for (const reply of replies) {
      expect(reply.isError).not.toBe(true);
      expect(reply.structuredContent).toMatchObject({
        members: [expect.objectContaining({ email: "tester@example.com" })],
      });
    }
  });
});
