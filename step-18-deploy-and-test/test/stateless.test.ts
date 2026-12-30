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
      "open_order_form",
      "add_to_draft",
      "view_draft",
      "clear_draft",
      "submit_draft",
      "list_my_companies",
      "get_company_settings",
      "update_company_settings",
      "update_company_playbook",
      "invite_member",
      "remove_member",
      "search_sales_policy",
      "find_products",
      "add_policy_document",
      "bulk_import_orders",
      "get_import_status",
      "start_sales_report",
      "get_report_status",
      "approve_report",
      "generate_sales_report",
      "cancel_sales_report",
      "list_recent_events",
    ]);

    // The writes and their hints; every other tool only reads.
    const writes: Record<string, NonNullable<ListedTool["annotations"]>> = {
      // Adds an order, never changes or deletes one; twice makes two orders.
      create_order: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Changes only the caller's draft; adding twice adds twice.
      add_to_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Discards the draft for good; clearing again changes nothing more.
      clear_draft: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Adds an order, but the same draft never makes a second one.
      submit_draft: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Overwrites the old values; the same call twice leaves the same settings.
      update_company_settings: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Adds a pending invitation; a repeat returns the same one.
      invite_member: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      // Overwrites the old values; the same call twice leaves the same playbook.
      update_company_playbook: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Takes away someone's access; removing them again changes nothing more.
      remove_member: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Replaces a policy document of the same name; the same call twice leaves the same passages.
      add_policy_document: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Queues rows that only add orders; the same call twice starts two imports.
      bulk_import_orders: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Adds a report record and starts a job; the same call twice starts two reports.
      start_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // The same run as start_sales_report, started as a task; twice makes two reports.
      generate_sales_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      // Stops a report for good; cancelling it again changes nothing more.
      cancel_sales_report: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      // Only sends an event; approving the same report twice publishes it once.
      approve_report: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    };

    for (const tool of tools) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
      const expected = writes[tool.name] ?? { readOnlyHint: true, destructiveHint: false };
      expect(tool.annotations, tool.name).toMatchObject(expected);
    }
  });

  it("offers exactly the four widget resources and no prompts", async () => {
    const { resources } = await rpc<{ resources: { uri: string; mimeType?: string }[] }>("resources/list", {});
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "ui://stockroom/order-form.html",
      "ui://stockroom/orders-table.html",
      "ui://stockroom/sales-chart.html",
      "ui://stockroom/task-status.html",
    ]);
    for (const r of resources) expect(r.mimeType, r.uri).toBe("text/html;profile=mcp-app");

    // No prompts registered: the server doesn't serve the method at all.
    const { body } = await postRpc("prompts/list", {});
    expect(body.result).toBeUndefined();
    expect(body.error?.code).toBe(METHOD_NOT_FOUND);
  });

  it("advertises tools and resources, but no prompts, in its capabilities", async () => {
    // server/discover replaces the initialize handshake in 2026-07-28: it is
    // where a client reads what this server offers.
    const { capabilities } = await rpc<{ capabilities: Record<string, unknown> }>("server/discover", {});
    expect(capabilities.tools).toBeDefined();
    expect(capabilities.resources).toBeDefined();
    expect(capabilities.prompts).toBeUndefined();
    // Skills over MCP (step 10) is declared as an extension, not a primitive.
    expect(capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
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
