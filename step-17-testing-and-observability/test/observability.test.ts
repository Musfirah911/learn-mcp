import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { ACCESS_SCOPE } from "../src/auth/scopes";
import { EventWorkSchema } from "../src/events/schema";
import { type ConsumerEnv, handleImportBatch } from "../src/imports/consumer";
import { ImportMessageSchema } from "../src/imports/schema";
import { ReportParamsSchema } from "../src/reports/schema";
import { TenantContextSchema, runAsTenant } from "../src/tenant/context";
import { registerTenantTool } from "../src/tenant/tool";
import { storageError, toolError } from "../src/tools/errors";
import { PROTOCOL_VERSION } from "./helpers";

// One `tool_call` line for every call, from the one wrapper every tool goes through; nothing private in any
// line; a logger that fails changes nothing; and queue messages from before trace context still work.
// No database: the wrapper is called the way the SDK calls it.

const testEnv = env as unknown as Env;

// Things that must never reach a log: an email, a name, a token, a confirmation code, CSV text, a database
// error's own message.
const SECRETS = ["priya@example.test", "Priya Sharma", "tok_live_abc123", "CONFIRM-9Z", "order_no,order_date", "Key (org_id, email)"];
const [EMAIL, NAME, TOKEN, CODE, CSV, DB_MESSAGE] = SECRETS as [string, string, string, string, string, string];

const newTenant = () =>
  TenantContextSchema.parse({
    orgId: "org_a",
    userId: `user_${crypto.randomUUID()}`,
    role: "member",
    tier: "shared",
    dbBinding: null,
    requestId: crypto.randomUUID(),
  });

type Callback = (args: unknown, ctx: unknown) => Promise<unknown>;
type Registered = { inputSchema: z.ZodObject };

/** A tool registered through the real wrapper, with what the SDK would be given. */
function makeTool(run: (note: string) => Promise<{ isError?: boolean; content: { type: "text"; text: string }[] }>) {
  let config!: Registered;
  let callback!: Callback;
  const server = {
    registerTool: (_name: string, c: Registered, cb: Callback) => void ([config, callback] = [c, cb]),
  };
  registerTenantTool(
    server as never,
    "test_tool",
    {
      title: "Test",
      description: "Test",
      inputSchema: z.strictObject({ note: z.string().max(200) }),
      outputSchema: z.object({}),
      annotations: { readOnlyHint: true },
      access: "read",
    },
    async ({ note }) => run(note),
  );
  return { config, callback };
}

const tenant = newTenant();
const ctx = () => ({ http: { authInfo: { extra: tenant } } });
const call = (callback: Callback, note = `${NAME} ${EMAIL} ${TOKEN} ${CODE} ${CSV}`) => callback({ note }, ctx());
const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

let lines: string[] = [];
beforeEach(() => {
  lines = [];
  for (const method of ["log", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));
  }
});
afterEach(() => void vi.restoreAllMocks());

const toolLines = () => lines.filter((l) => l.includes('"event":"tool_call"')).map((l) => JSON.parse(l) as Record<string, unknown>);
const expectNothingPrivate = () => {
  for (const secret of SECRETS) expect(lines.join("\n")).not.toContain(secret);
};

describe("one line per tool call", () => {
  const cases = [
    { name: "success", run: async (note: string) => reply(note), result: "ok", errorType: null },
    { name: "a refusal", run: async (note: string) => toolError(`No such product: ${note}`), result: "refused", errorType: "rejected" },
    {
      name: "a storage failure",
      run: async (note: string) => storageError("test_tool", Object.assign(new Error(`${DB_MESSAGE} ${note}`), { code: "23505" }), "Try again."),
      result: "error",
      errorType: "storage",
    },
    {
      name: "a thrown exception",
      run: async (note: string): Promise<ReturnType<typeof reply>> => {
        throw new Error(`${DB_MESSAGE} ${note}`);
      },
      result: "error",
      errorType: "exception",
    },
  ];

  it.each(cases)("$name", async ({ run, result, errorType }) => {
    await call(makeTool(run).callback);

    expect(toolLines()).toHaveLength(1);
    expect(toolLines()[0]).toMatchObject({ tool: "test_tool", orgId: "org_a", userId: tenant.userId, requestId: tenant.requestId, result, errorType });
    expect(toolLines()[0]!.durationMs).toEqual(expect.any(Number));
    expectNothingPrivate();
  });

  it("arguments the schema refuses are logged from the schema check, without the arguments", async () => {
    const { config } = makeTool(async () => reply("never"));
    const checked = await runAsTenant(tenant, async () => config.inputSchema["~standard"].validate({ note: CSV, [EMAIL]: TOKEN }));

    expect(checked.issues).toBeDefined();
    expect(toolLines()).toEqual([expect.objectContaining({ tool: "test_tool", result: "refused", errorType: "invalid_input" })]);
    expectNothingPrivate();
  });

  it("arguments that pass the schema write nothing until the tool runs", async () => {
    const { config } = makeTool(async () => reply("never"));
    await runAsTenant(tenant, async () => config.inputSchema["~standard"].validate({ note: "fine" }));
    expect(lines).toEqual([]);
  });
});

describe("through the MCP SDK", () => {
  // The same handler index.ts uses, with one tool, so this proves the SDK really goes through the wrapper.
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "t", version: "1" });
      registerTenantTool(
        server,
        "test_tool",
        {
          title: "Test",
          description: "Test",
          inputSchema: z.strictObject({ note: z.string().max(200) }),
          outputSchema: z.object({}),
          annotations: { readOnlyHint: true },
          access: "read",
        },
        async () => ({ content: [], structuredContent: {} }),
      );
      return server;
    },
    { route: "/mcp" },
  );

  async function send(args: Record<string, unknown>): Promise<string> {
    const request = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "test_tool",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "test_tool",
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const authInfo = { token: TOKEN, clientId: "c", scopes: [ACCESS_SCOPE.read], extra: tenant };
    return (await runAsTenant(tenant, () => handler.fetch(request, { authInfo }))).text();
  }

  it.each([
    ["a good call", { note: "fine" }, "ok", null],
    ["refused arguments", { note: CSV, [EMAIL]: CODE }, "refused", "invalid_input"],
  ] as const)("%s writes exactly one line", async (_name, args, result, errorType) => {
    await send(args);
    expect(toolLines()).toEqual([expect.objectContaining({ tool: "test_tool", result, errorType })]);
    expectNothingPrivate();
  });
});

describe("a logger that fails", () => {
  it.each([
    ["success", async () => reply("done"), "done"],
    ["a failure that logs", async () => storageError("test_tool", new Error("x"), "Try again."), "Try again."],
  ] as const)("does not change the answer on %s", async (_name, run, text) => {
    const broken = () => {
      throw new Error("logger is down");
    };
    vi.spyOn(console, "log").mockImplementation(broken);
    vi.spyOn(console, "error").mockImplementation(broken);

    const result = (await call(makeTool(run).callback)) as ReturnType<typeof reply>;
    expect(result.content[0]!.text).toContain(text);
  });
});

describe("queue messages and Workflow input, with and without trace context", () => {
  const envelope = { orgId: "org_a", userId: "user_a", requestId: crypto.randomUUID() };
  const trace = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
  const row = { rowNo: 1, orderNo: "1", orderDate: "2026-01-01", customerEmail: EMAIL, product: "p", quantity: "1", unitPrice: "1" };
  const oldImport = { v: 1, tenant: envelope, importId: crypto.randomUUID(), rows: [row] };

  it.each([
    ["an import", ImportMessageSchema, oldImport],
    ["an event", EventWorkSchema, { v: 1, kind: "event", tenant: envelope, eventId: "evt_1" }],
    ["a delivery", EventWorkSchema, { v: 1, kind: "delivery", tenant: envelope, eventId: "evt_1", subscriptionId: "s" }],
    ["a sweep", EventWorkSchema, { v: 1, kind: "sweep", tenant: envelope }],
    ["report params", ReportParamsSchema, { tenant: envelope, year: 2025 }],
  ] as const)("%s in the old format still parses, and so does the new one", (_name, schema, old) => {
    expect(schema.parse(old)).toEqual(old);
    expect(schema.parse({ ...old, trace })).toEqual({ ...old, trace });
    // A bad trace is dropped: it never costs someone their import or report.
    expect((schema.parse({ ...old, trace: { traceId: EMAIL } }) as { trace?: unknown }).trace).toBeUndefined();
  });

  it("the consumer accepts an old-format message and logs no row", async () => {
    const message = { body: oldImport, ack: vi.fn(), retry: vi.fn() };
    // The database can't be reached in the fast set, so the message is retried: it got past the format check.
    await handleImportBatch({ queue: "learn-mcp-step-17-order-imports", messages: [message] }, { ...testEnv, HYPERDRIVE: { connectionString: "postgresql://x:x@unreachable.invalid:5432/none" } } as unknown as ConsumerEnv);

    const line = lines.find((l) => l.includes('"event":"import_message"'))!;
    expect(JSON.parse(line)).toMatchObject({ outcome: "retry", orgId: "org_a", requestId: envelope.requestId, rows: 1 });
    expect(message.retry).toHaveBeenCalledOnce();
    expectNothingPrivate();
  });
});
