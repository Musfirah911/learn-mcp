import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COMPARABLE_QUESTIONS } from "../../src/sales/questions";
import { ADMIN_ONLY_TEXT, type ToolResult, callToolAs, orgIdOf, postRpc, rpcReply } from "../helpers";
import { type SignedInUser, signInWithOAuth } from "../oauth";

// Negative tests for the tenant context, through /mcp with real tokens: a
// removed member, a demoted admin, and tool arguments that name another
// company or user. Each attempt must fail. Plus the per-call log line, and a
// check on the source that every tool goes through registerTenantTool.

const testEnv = env as unknown as Env;

let caller: SignedInUser;
let other: SignedInUser;

beforeAll(async () => {
  caller = await signInWithOAuth("tenancy-caller@example.com");
  other = await signInWithOAuth("tenancy-other@example.com");
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A valid call to every tool, so only the extra argument can be wrong. */
const VALID_CALLS: { name: string; args: Record<string, unknown> }[] = [
  { name: "list_company_members", args: {} },
  { name: "describe_schema", args: {} },
  { name: "answer_business_question", args: { question: "top_customers" } },
  { name: "compare_designs", args: { question: COMPARABLE_QUESTIONS[0] } },
  { name: "list_orders", args: { limit: 5 } },
  { name: "get_sales_summary", args: { group_by: "month" } },
  { name: "create_order", args: { customer: "nobody@example.com", items: [{ product: "Nothing", quantity: 1 }] } },
  { name: "list_my_companies", args: {} },
  { name: "get_company_settings", args: {} },
  { name: "update_company_settings", args: { currency: "USD" } },
  { name: "update_company_playbook", args: { monthly_revenue_target: 50000 } },
  { name: "invite_member", args: { email: "nobody@example.com" } },
  { name: "remove_member", args: { email: "nobody@example.com" } },
  { name: "search_sales_policy", args: { question: "how much discount can I give?" } },
  { name: "find_products", args: { query: "something to stop pipe leaks" } },
  { name: "add_policy_document", args: { name: "zz-probe", text: "# Probe\n1. A probe rule." } },
  { name: "bulk_import_orders", args: { csv: "not,the,header" } },
  { name: "get_import_status", args: {} },
  { name: "start_sales_report", args: { year: 2025 } },
  { name: "generate_sales_report", args: { from_year: 2025 } },
  { name: "get_report_status", args: {} },
  { name: "cancel_sales_report", args: { report_id: "2f1d6f0a-52a5-4d0c-8a51-6f0c3f8f5b10" } },
  { name: "approve_report", args: { report_id: "2f1d6f0a-52a5-4d0c-8a51-6f0c3f8f5b10" } },
  { name: "open_order_form", args: {} },
  { name: "add_to_draft", args: { product: "Nothing", quantity: 1 } },
  { name: "view_draft", args: {} },
  { name: "clear_draft", args: {} },
  { name: "submit_draft", args: {} },
  { name: "list_recent_events", args: {} },
];

describe("a removed member", () => {
  it("gets 403 on a tool call with a token that is still valid", async () => {
    const removed = await signInWithOAuth("tenancy-removed@example.com");
    expect((await callToolAs(removed.accessToken, "list_company_members")).isError).toBeFalsy();

    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(removed.userId).run();

    const { status, body } = await postRpc(
      "tools/call",
      { name: "list_company_members", arguments: {} },
      "list_company_members",
      removed.accessToken,
    );
    expect(status).toBe(403);
    expect(JSON.stringify(body)).toMatch(/not a member of this company/);
  });
});

describe("a demoted admin", () => {
  it("is refused an admin tool on the next call, with the same token", async () => {
    const demoted = await signInWithOAuth("tenancy-demoted@example.com");
    expect((await callToolAs(demoted.accessToken, "list_company_members")).isError).toBeFalsy();

    await testEnv.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?`).bind(demoted.userId).run();

    const result = await callToolAs(demoted.accessToken, "list_company_members");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(ADMIN_ONLY_TEXT);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe("a tool argument that names another company or user", () => {
  const FIELDS = ["org_id", "orgId", "user_id", "userId"] as const;

  it.each(VALID_CALLS)("is refused by $name", async ({ name, args }) => {
    const ids = { org: await orgIdOf(other.userId), user: other.userId };
    for (const field of FIELDS) {
      const value = field.startsWith("org") ? ids.org : ids.user;
      const result = await callToolAs(caller.accessToken, name, { ...args, [field]: value });
      expect(result.isError, `${name} with ${field}`).toBe(true);
      expect(result.structuredContent, `${name} with ${field}`).toBeUndefined();
      // Refused for the extra field, not for anything else in the call.
      expect(result.content[0]?.text, `${name} with ${field}`).toContain(field);
    }
  });

  it("can't even be described: no tool's input has a company or user field, and none allows extra fields", async () => {
    const { result } = await rpcReply<{ tools: { name: string; inputSchema: Record<string, unknown> }[] }>(
      "tools/list",
      {},
      undefined,
      caller.accessToken,
    );
    const tools = result!.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(VALID_CALLS.map((c) => c.name).sort());
    for (const tool of tools) {
      const properties = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
      for (const property of properties) {
        expect(property, tool.name).not.toMatch(/(org|organization|company|tenant|user)_?id/i);
      }
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    }
  });
});

describe("one log line per tool call", () => {
  it("names the company, user, request, tool, outcome, time and duration, and nothing from the arguments", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });

    const probe = "zz-log-probe-customer";
    await callToolAs(caller.accessToken, "list_orders", { customer: probe });

    const toolLines = lines.filter((line) => line.includes(`"event":"tool_call"`));
    expect(toolLines).toHaveLength(1);
    const entry = JSON.parse(toolLines[0]!) as Record<string, unknown>;
    expect(entry).toEqual({
      event: "tool_call",
      // The audit fields (SECURITY.md R14): when, and who as user:<id>. test/security-audit.test.ts covers them in full.
      at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      actor: `user:${caller.userId}`,
      tool: "list_orders",
      orgId: await orgIdOf(caller.userId),
      userId: caller.userId,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      outcome: "ok",
      result: "ok",
      errorType: null,
      durationMs: expect.any(Number),
    });
    expect(toolLines[0]).not.toContain(probe);
  });

  it("records a refused call as an error", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });

    const result: ToolResult = await callToolAs(caller.accessToken, "list_orders", { cursor: "not-a-cursor" });
    expect(result.isError).toBe(true);

    const entry = JSON.parse(lines.find((line) => line.includes(`"event":"tool_call"`))!) as Record<string, unknown>;
    expect(entry).toMatchObject({ tool: "list_orders", outcome: "error" });
  });
});

describe("every tool goes through registerTenantTool", () => {
  const sources = import.meta.glob("../../src/tools/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
    string,
    string
  >;
  const toolFiles = Object.entries(sources).filter(([, source]) => /registerTenantTool\(|\.registerTool\(/.test(source));

  it("found one file per tool", () => {
    expect(toolFiles).toHaveLength(VALID_CALLS.length);
  });

  it.each(toolFiles)("%s registers through registerTenantTool and doesn't import the driver", (_file, source) => {
    expect(source).toMatch(/registerTenantTool\(/);
    expect(source).not.toMatch(/\.registerTool\(/);
    expect(source).not.toMatch(/from "pg"/);
    expect(source).not.toMatch(/requireTenant|currentTenant/);
  });
});
