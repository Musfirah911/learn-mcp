import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, inject, it, vi } from "vitest";
import * as z from "zod";
import { copyDemoCompany } from "../db/seed";
import { type EventMessage, handleEventMessage } from "../src/events/consumer";
import { type QueueMessage, handleImportBatch } from "../src/imports/consumer";
import { IMPORT_QUEUE, type ImportMessage } from "../src/imports/schema";
import { TASKS_EXTENSION } from "../src/reports/tasks";
import { SKILLS_FAILED, skillSource } from "../src/skills/source";
import { TASK_FAILED, logged as loggedTask } from "../src/tasks/handlers";
import { TenantContextSchema } from "../src/tenant/context";
import { registerTenantTool } from "../src/tenant/tool";
import { storageError } from "../src/tools/errors";
import { withOwnerDb } from "./db";
import { SECRET, fakeInternet } from "./event-helpers";
import { PROTOCOL_VERSION, type RpcError, type ToolResult, orgIdOf, postRpc, postRpcRaw } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// SECURITY.md R8: no secret, token, connection string or email address in any log line, error or tool result.
//
// The Worker runs in the same runtime as this test, so spying on console.* sees every line it writes. The test
// drives the paths where a secret could slip out (every tool with bad and good input, the guard's refusals, a
// queue message that can't be read, a storage failure whose message holds a secret) and then scans everything
// that was logged or returned for the secrets this run really uses.
// A tool that throws something unexpected is caught by registerTenantTool, which answers in plain words and logs
// only a code (SECURITY.md R8, instruction 6); that is driven here too, through a stand-in server.
// The skill and tasks/* handlers have their own catch, driven here too. The ui:// resources return fixed files
// and there are no prompts, so neither has anything to throw.

vi.setConfig({ testTimeout: 240_000 });

const testEnv = env as unknown as Env & { BETTER_AUTH_SECRET: string; REQUEST_STATE_SECRET: string };
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";
const CANARY = "CANARY-ARGUMENT-VALUE-7731";
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };

/** The tools that exist to show or name members, so an email address in their result is their job. */
const MAY_SHOW_EMAILS = new Set(["list_company_members", "invite_member", "remove_member"]);

type Reply = { status: number; body: { result?: ToolResult; error?: RpcError } };

let admin: SignedInUser;
let member: SignedInUser;
let outsider: SignedInUser;
let removed: SignedInUser;
let orgId: string;
let tools: { name: string }[] = [];

// What was logged, and what the server said, with who said it.
const logged: string[] = [];
const returned: { from: string; text: string }[] = [];

const asText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value));

beforeEach(() => {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(asText).join(" ")));
  }
});
afterEach(() => void vi.restoreAllMocks());

/** Everything a reply holds, for scanning: the tool's text and structured result, or the protocol error. */
function textOf(reply: Reply): string {
  return JSON.stringify(reply.body.error ?? reply.body.result ?? null);
}
function remember(from: string, reply: Reply): Reply {
  returned.push({ from, text: textOf(reply) });
  return reply;
}
const call = async (user: SignedInUser, name: string, args: Record<string, unknown>) =>
  remember(name, await postRpc<ToolResult>("tools/call", { name, arguments: args }, name, user.accessToken));
const callRaw = async (user: SignedInUser, name: string, args: Record<string, unknown>) =>
  remember(name, await postRpcRaw<ToolResult>("tools/call", { name, arguments: args }, name, user.accessToken));

/** A raw request to /mcp, for what the guard answers before any tool runs. */
async function fetchRaw(authorization: string | undefined, label: string): Promise<number> {
  const response = await exports.default!.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/list",
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const headers = [...response.headers].map(([k, v]) => `${k}: ${v}`).join("\n");
  returned.push({ from: label, text: `${response.status}\n${headers}\n${await response.text()}` });
  return response.status;
}

/** Parts of a connection string a leak could take: the whole URL, and its password. */
function connectionSecrets(label: string, url: string): { label: string; value: string }[] {
  const password = new URL(url).password;
  return [{ label: `${label} connection string`, value: url }, ...(password.length >= 8 ? [{ label: `${label} password`, value: decodeURIComponent(password) }] : [])];
}

function secrets(): { label: string; value: string }[] {
  return [
    { label: "admin's access token", value: admin.accessToken },
    { label: "member's access token", value: member.accessToken },
    { label: "outsider's access token", value: outsider.accessToken },
    { label: "removed member's access token", value: removed.accessToken },
    { label: "BETTER_AUTH_SECRET", value: testEnv.BETTER_AUTH_SECRET },
    { label: "REQUEST_STATE_SECRET", value: testEnv.REQUEST_STATE_SECRET },
    { label: "webhook secret", value: SECRET },
    { label: "webhook secret key", value: SECRET.slice("whsec_".length) },
    ...connectionSecrets("connector", inject("connectorDatabaseUrl")),
    ...connectionSecrets("owner", inject("ownerDatabaseUrl")),
    ...connectionSecrets("enterprise connector", inject("enterpriseConnectorDatabaseUrl")),
    ...connectionSecrets("enterprise owner", inject("enterpriseOwnerDatabaseUrl")),
  ];
}

/** Shapes that mean a secret, whichever one: a signed token, a bearer header, a connection string with a password. */
const SECRET_SHAPES: [string, RegExp][] = [
  ["a signed token", /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["a bearer header", /Bearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ["a connection string with a password", /postgres(?:ql)?:\/\/[^\s"'`/:@]+:[^\s"'`@]+@/i],
  ["a webhook secret", /whsec_[A-Za-z0-9+/=]{8,}/],
];
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;

function leaks(where: string, haystack: string): string[] {
  const found: string[] = [];
  for (const { label, value } of secrets()) if (value && haystack.includes(value)) found.push(`${where} holds the ${label}`);
  for (const [label, shape] of SECRET_SHAPES) if (shape.test(haystack)) found.push(`${where} holds ${label}`);
  return found;
}

beforeAll(async () => {
  admin = await signInWithOAuth("secrets-admin@example.com");
  outsider = await signInWithOAuth("secrets-outsider@example.com");
  orgId = await orgIdOf(admin.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));

  const join = async (email: string, role: "admin" | "member") => {
    const first = await signInWithOAuth(email);
    await testEnv.AUTH_DB.batch([
      testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(first.userId),
      testEnv.AUTH_DB
        .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`)
        .bind(crypto.randomUUID(), orgId, first.userId, role, new Date().toISOString()),
    ]);
    return signInWithOAuth(email);
  };
  member = await join("secrets-member@example.com", "member");
  removed = await join("secrets-removed@example.com", "member");

  const { body } = await postRpc<{ tools: { name: string }[] }>("tools/list", {}, undefined, admin.accessToken);
  tools = body.result!.tools;
}, 240_000);

// ------------------------------------------------------------------ the runs

describe("drive every path where a secret could slip out", () => {
  it("every tool, with input it refuses, as an admin and as a plain member", async () => {
    expect(tools.length).toBeGreaterThan(25);
    for (const { name } of tools) {
      await callRaw(admin, name, {});
      await callRaw(admin, name, { __not_an_argument__: CANARY });
      await callRaw(member, name, {});
      await callRaw(outsider, name, { __not_an_argument__: CANARY });
    }
  });

  it("the tools that read, with good input, as an admin, and the admin-only ones as a member", async () => {
    const reads: [string, Record<string, unknown>][] = [
      ["list_orders", {}],
      ["list_orders", { customer: CANARY }],
      ["get_sales_summary", { group_by: "month" }],
      ["answer_business_question", { question: "top_customers" }],
      ["describe_schema", {}],
      ["get_company_settings", {}],
      ["list_company_members", {}],
      ["list_my_companies", {}],
      ["view_draft", {}],
      ["get_report_status", {}],
      ["get_report_status", { report_id: crypto.randomUUID() }],
      ["get_import_status", { import_id: crypto.randomUUID() }],
      ["list_recent_events", {}],
    ];
    for (const [name, args] of reads) await call(admin, name, args);
    for (const [name, args] of [["list_company_members", {}], ["get_company_settings", {}], ["update_company_settings", { currency: "EUR" }], ["remove_member", { email: "secrets-removed@example.com" }]] as const) {
      await call(member, name, args);
    }
  });

  it("the tools that write: refused for a name that doesn't exist, and done for one that does", async () => {
    // Refusals: the argument values must not be echoed into any log line (the canary is one).
    await call(admin, "create_order", { customer: CANARY, items: [{ product: DRILL, quantity: 1 }] });
    await call(admin, "create_order", { customer: AL_NOOR, items: [{ product: CANARY, quantity: 1 }] });
    await call(admin, "add_to_draft", { customer: CANARY, product: DRILL, quantity: 1 });
    await call(admin, "remove_member", { email: `${CANARY.toLowerCase()}@example.com` });
    await call(admin, "approve_report", { report_id: crypto.randomUUID() });
    await call(admin, "cancel_sales_report", { report_id: crypto.randomUUID() });
    // Successes.
    await call(admin, "create_order", { customer: AL_NOOR, items: [{ product: DRILL, quantity: 1 }] });
    await call(admin, "update_company_settings", { currency: "EUR" });
    await call(admin, "update_company_playbook", { monthly_revenue_target: 1000, product_terms: "Net 30", signoff_steps: ["Finance"] });
    await call(admin, "add_policy_document", { document: "secrets-check", text: "Discounts above 10 percent need a manager." });
    await call(admin, "invite_member", { email: "secrets-invited@example.com", role: "member" });
    await call(admin, "clear_draft", {});
  });

  it("an import: the tool, a CSV the consumer can't accept, and a message it can't read", async () => {
    const messages: ImportMessage[] = [];
    vi.spyOn(testEnv.ORDER_IMPORTS, "sendBatch").mockImplementation(async (sent) => {
      for (const m of sent) messages.push(m.body as ImportMessage);
      return {} as QueueSendBatchResponse;
    });
    const csv = [HEADER, `IMP-SEC-001,2024-03-05,${AL_NOOR},${CANARY},1,80.00`, `IMP-SEC-002,2024-03-05,nobody@nowhere.example,${DRILL},1,80.00`].join("\n");
    const started = await call(admin, "bulk_import_orders", { csv });
    expect(started.body.result?.isError, textOf(started)).toBeFalsy();
    const batch: QueueMessage[] = messages.map((body) => ({ body, ack() {}, retry() {} }));
    await handleImportBatch({ queue: IMPORT_QUEUE, messages: batch }, testEnv);
    // A message that isn't valid, with a canary and a secret-shaped value inside: the consumer logs a code, not the body.
    await handleImportBatch(
      { queue: IMPORT_QUEUE, messages: [{ body: { v: 1, junk: CANARY, token: admin.accessToken, url: inject("connectorDatabaseUrl") }, ack() {}, retry() {} }] },
      testEnv,
    );
    await call(admin, "get_import_status", { import_id: (started.body.result!.structuredContent as { import_id: string }).import_id });
  });

  it("an event message that can't be read, and the event and task requests with bad input", async () => {
    const message: EventMessage = { body: { v: 1, junk: CANARY, token: admin.accessToken }, attempts: 1, ack() {}, retry() {} };
    await handleEventMessage(message, IMPORT_QUEUE, testEnv);
    // A pretend internet, so the address checks never reach a real one.
    fakeInternet({});

    const FINAL = { extensions: { "io.modelcontextprotocol/events": {} } };
    const taskId = crypto.randomUUID();
    for (const [method, params, name, caps] of [
      ["events/list", {}, undefined, FINAL],
      ["events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: "http://169.254.169.254/latest", secret: SECRET } }, "order.created", FINAL],
      ["events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: `https://${CANARY}.invalid/`, secret: SECRET } }, "order.created", FINAL],
      ["events/unsubscribe", { name: "order.created", delivery: { url: `https://${CANARY}.invalid/` } }, "order.created", FINAL],
      ["tasks/get", { taskId }, taskId, TASKS],
      ["tasks/update", { taskId, inputResponses: { x: { action: "accept" } } }, taskId, TASKS],
      ["tasks/cancel", { taskId }, taskId, TASKS],
      ["resources/read", { uri: `skill://stockroom/${CANARY}/SKILL.md` }, undefined, {}],
    ] as const) {
      remember(method, await postRpc(method, { ...params }, name, admin.accessToken, caps as Record<string, unknown>));
    }
  });

  it("the guard's refusals: no token, a made-up one, a changed one, and one for someone since removed", async () => {
    // The real token with its signature changed: the guard must refuse it without printing it.
    const [header, payload, signature] = admin.accessToken.split(".");
    const statuses = [
      await fetchRaw(undefined, "no token"),
      await fetchRaw("Bearer not-a-real-token", "made-up token"),
      await fetchRaw("Basic YWxhZGRpbjpvcGVuc2VzYW1l", "wrong kind of credential"),
      await fetchRaw(`Bearer ${header}.${payload}.${signature!.slice(0, -4)}AAAA`, "token with a changed signature"),
    ];
    for (const status of statuses) expect(status).toBeGreaterThanOrEqual(400);

    await testEnv.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?`).bind(removed.userId).run();
    expect(await fetchRaw(`Bearer ${removed.accessToken}`, "removed member")).toBe(403);
  });

  it("a tool that throws something nobody planned for answers in plain words and logs only a code", async () => {
    // A tool registered through registerTenantTool, on a stand-in server that hands back the callback the SDK would call.
    type Callback = (input: Record<string, unknown>, ctx: unknown) => Promise<ToolResult>;
    const register = (handler: () => Promise<never>): Callback => {
      // Assigned inside the stand-in server below, so TypeScript can't see it: start from a cast, not a bare declaration.
      let callback = undefined as Callback | undefined;
      const server = {
        registerTool: (_name: string, _config: unknown, cb: Callback) => {
          callback = cb;
        },
      };
      registerTenantTool(
        server as unknown as McpServer,
        "boom",
        {
          title: "Boom",
          description: "Throws, to prove what the model is told.",
          inputSchema: z.strictObject({}),
          outputSchema: z.strictObject({}),
          access: "read",
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        handler,
      );
      return callback!;
    };
    const tenant = TenantContextSchema.parse({ orgId, userId: admin.userId, role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });
    const ctx = { http: { authInfo: { extra: tenant } } };

    const poison = new Error(
      `connection to ${inject("connectorDatabaseUrl")} failed for Bearer ${admin.accessToken}; Key (email)=(secrets-admin@example.com) already exists; ${CANARY}`,
    );
    Object.assign(poison, { code: "08006" });
    const result = await register(async () => {
      throw poison;
    })({}, ctx);
    returned.push({ from: "a tool that throws", text: JSON.stringify(result) });

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^Something unexpected went wrong, so this may not have finished\. Please check whether it went through/);
    expect(result.content[0]?.text).not.toContain(CANARY);
    // The log has the code and the tool, and nothing the message said.
    const line = logged.find((l) => l.includes('"event":"tool_exception"'));
    expect(JSON.parse(line!)).toEqual({ tool: "boom", event: "tool_exception", code: "08006" });
    // The one audit line for the call says it ended in an exception.
    expect(logged.some((l) => l.includes('"event":"tool_call"') && l.includes('"tool":"boom"') && l.includes('"outcome":"exception"'))).toBe(true);

    // A ProtocolError is thrown on purpose, with a message written for people: it goes on as it is.
    const deliberate = new ProtocolError(ProtocolErrorCode.InternalError, "A message written for people.");
    await expect(
      register(async () => {
        throw deliberate;
      })({}, ctx),
    ).rejects.toBe(deliberate);
  });

  it("a skill or task handler that throws answers in plain words and logs only a code", async () => {
    const tenant = TenantContextSchema.parse({ orgId, userId: admin.userId, role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });
    const poison = () =>
      Object.assign(new Error(`connection to ${inject("connectorDatabaseUrl")} failed for Bearer ${admin.accessToken}; ${CANARY}`), { code: "08006" });
    const thrownBy = (run: () => unknown) =>
      Promise.resolve()
        .then(run)
        .then(
          () => undefined,
          (error: unknown) => error as ProtocolError,
        );

    // Skills: the playbook can't be read, from the cache or anything behind it.
    vi.spyOn(testEnv.SETTINGS_CACHE, "get").mockImplementation(() => {
      throw poison();
    });
    type SkillCtx = Parameters<typeof skillSource.list>[1];
    const ctx = { http: { authInfo: { extra: tenant } } } as unknown as SkillCtx;
    const playbookUri = "skill://stockroom/company-playbook/SKILL.md";
    for (const run of [() => skillSource.list({}, ctx), () => skillSource.get!(playbookUri, ctx), () => skillSource.read!(playbookUri, ctx)]) {
      const error = await thrownBy(run);
      expect(error).toBeInstanceOf(ProtocolError);
      expect(error!.message).toBe(SKILLS_FAILED);
      returned.push({ from: "a skill handler that throws", text: error!.message });
    }

    // Tasks: every tasks/* method runs inside this one wrapper.
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const error = await thrownBy(() =>
        loggedTask(method, tenant, async () => {
          throw poison();
        }),
      );
      expect(error, method).toBeInstanceOf(ProtocolError);
      expect(error!.message, method).toBe(TASK_FAILED);
      returned.push({ from: method, text: error!.message });
    }
  });

  it("a storage failure whose own message holds a secret reaches neither the log nor the model", () => {
    const poison = new Error(
      `connection to ${inject("connectorDatabaseUrl")} failed for Bearer ${admin.accessToken}; Key (email)=(secrets-admin@example.com) already exists; ${CANARY}`,
    );
    Object.assign(poison, { code: "08006", table: "orders", constraint: "orders_pkey" });
    const result = storageError("create_order", poison, "Please try again in a moment.");
    returned.push({ from: "storageError", text: JSON.stringify(result) });
    expect(result.isError).toBe(true);
  });
});

// ---------------------------------------------------------------- the scans

describe("what was logged", () => {
  it("was captured at all (so the scans below mean something)", () => {
    expect(logged.length).toBeGreaterThan(20);
    expect(logged.some((line) => line.includes('"event":"tool_call"'))).toBe(true);
  });

  it("holds no secret, token or connection string", () => {
    const found = logged.flatMap((line, i) => leaks(`log line ${i} (${line.slice(0, 80)})`, line));
    expect(found).toEqual([]);
  });

  it("holds no email address, and none of the argument values a caller sent", () => {
    for (const line of logged) {
      expect(line, line).not.toMatch(EMAIL);
      expect(line, line).not.toContain(CANARY);
    }
  });

  it("is made of JSON lines that name an event and carry codes, not messages", () => {
    for (const line of logged) {
      // A line from a library (Better Auth, the runtime) may not be ours; the scans above still cover it.
      if (!line.startsWith("{")) continue;
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(typeof parsed.event === "string" || typeof parsed.tool === "string", line).toBe(true);
      // Free text in a log line is where a secret or a row value ends up; these keys would carry it.
      for (const key of ["message", "detail", "stack", "body", "args", "arguments", "token", "authorization", "email", "csv"]) {
        expect(parsed, `${key} in ${line}`).not.toHaveProperty(key);
      }
    }
  });
});

describe("what the server returned", () => {
  it("was captured, from tools, from the guard and from the event and task methods", () => {
    expect(returned.length).toBeGreaterThan(80);
    expect(returned.some((r) => r.from === "removed member")).toBe(true);
  });

  it("holds no secret, token or connection string, in any tool result, error or refusal", () => {
    const found = returned.flatMap((r) => leaks(`reply from ${r.from}`, r.text));
    expect(found).toEqual([]);
  });

  it("names no signed-in user's email address except where the tool exists to show members", () => {
    const emails = ["secrets-admin@example.com", "secrets-member@example.com", "secrets-outsider@example.com", "secrets-removed@example.com"];
    for (const { from, text } of returned) {
      if (MAY_SHOW_EMAILS.has(from)) continue;
      for (const email of emails) expect(text, `reply from ${from}`).not.toContain(email);
    }
  });

  it("never repeats the raw text of a failure: no stack, file path or SQL in a refusal", () => {
    for (const { from, text } of returned) {
      expect(text, `reply from ${from}`).not.toMatch(/\bat [\w.<>]+ \(|node_modules|\.ts:\d+|SELECT .* FROM|INSERT INTO|ZodError/);
    }
  });
});
