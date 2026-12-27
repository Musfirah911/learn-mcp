import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { copyDemoCompany } from "../db/seed";
import { MAX_CELL, MAX_CSV_BYTES, MAX_ROWS } from "../src/imports/schema";
import { MAX_MCP_BODY_BYTES, TOO_LARGE_MESSAGE } from "../src/limits";
import { TASKS_EXTENSION } from "../src/reports/tasks";
import { asConnector, withOwnerDb } from "./db";
import { PROTOCOL_VERSION, type RpcError, type ToolResult, orgIdOf, postRpc, postRpcRaw } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// SECURITY.md R7: oversized or malformed input.
//
// Part 1 reads every tool's advertised input schema (tools/list) and checks the audit: no tool accepts an
// argument it doesn't define, every text has a length limit, every number a sensible range, every list a
// maximum. A new tool that forgets one fails here, whatever it is called.
// Part 2 sends the bad values a model or a client could send, tool by tool, and checks the refusal is in plain
// words and that nothing was written.
// Part 3 covers what is not a tool argument: the request body, the size of an argument tree, confirmation
// answers, events/*, tasks/update and the CSV limits.

vi.setConfig({ testTimeout: 240_000 });

const testEnv = env as unknown as Env;
const AL_NOOR = "accounts@alnoortraders.example";
const DRILL = "Cordless Drill 18V";
const HEADER = "order_no,order_date,customer_email,product,quantity,unit_price";
const TASKS = { extensions: { [TASKS_EXTENSION]: {} } };

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  additionalProperties?: boolean | Schema;
  items?: Schema;
  anyOf?: Schema[];
  enum?: unknown[];
  const?: unknown;
  format?: string;
  pattern?: string;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
};
type ToolInfo = { name: string; inputSchema: Schema };

let admin: SignedInUser;
let orgId: string;
let tools: ToolInfo[] = [];

const text = (result: ToolResult | undefined) => result?.content[0]?.text ?? "";
const call = (name: string, args: Record<string, unknown>) =>
  postRpc<ToolResult>("tools/call", { name, arguments: args }, name, admin.accessToken);
/** One call with no confirmation answered, for a refusal that must come before any question. */
const callRaw = (name: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  postRpcRaw<ToolResult>("tools/call", { name, arguments: args, ...extra }, name, admin.accessToken);

/** The refusal's words, whether it came as a tool error or a protocol error (the SDK answers a bad argument as either). */
function refusalOf(reply: { body: { result?: ToolResult; error?: RpcError } }): string {
  return reply.body.error ? reply.body.error.message : text(reply.body.result);
}
const refused = (reply: { body: { result?: ToolResult; error?: RpcError } }) => reply.body.error !== undefined || reply.body.result?.isError === true;

/** The rows each kind of write would add, counted as the connector under row-level security. */
const counts = () =>
  asConnector(orgId, async (db) => {
    const one = async (sql: string) => (await db.query<{ n: number }>(sql)).rows[0]!.n;
    return {
      orders: await one(`SELECT count(*)::int AS n FROM public.orders`),
      imports: await one(`SELECT count(*)::int AS n FROM public.imports`),
      documents: await one(`SELECT count(*)::int AS n FROM public.policy_passages`),
    };
  });

beforeAll(async () => {
  admin = await signInWithOAuth("input-admin@example.com");
  orgId = await orgIdOf(admin.userId);
  await withOwnerDb(async (db) => expect(await copyDemoCompany(db, orgId)).toMatchObject({ copied: true }));
  const { body } = await postRpc<{ tools: ToolInfo[] }>("tools/list", {}, undefined, admin.accessToken);
  tools = body.result!.tools;
});

// --------------------------------------------------------- part 1: the audit

/** Every property of a schema, with the path that names it, looking inside lists and alternatives. */
function* walk(schema: Schema, path: string): Generator<{ path: string; schema: Schema }> {
  yield { path, schema };
  for (const [key, child] of Object.entries(schema.properties ?? {})) yield* walk(child, `${path}.${key}`);
  if (schema.items) yield* walk(schema.items, `${path}[]`);
  for (const option of schema.anyOf ?? []) yield* walk(option, path);
}

describe("every tool's input schema, as advertised, is bounded", () => {
  it("lists the tools", () => {
    expect(tools.length).toBeGreaterThan(25);
  });

  it("refuses any argument it doesn't define", () => {
    const loose = tools.filter((t) => t.inputSchema.additionalProperties !== false).map((t) => t.name);
    expect(loose, "tools whose input accepts unknown keys").toEqual([]);
  });

  it("gives every text a length limit, a fixed set of values or a fixed format", () => {
    const unbounded: string[] = [];
    for (const tool of tools) {
      for (const { path, schema } of walk(tool.inputSchema, tool.name)) {
        if (schema.type !== "string") continue;
        const bounded = schema.maxLength !== undefined || schema.enum || schema.const !== undefined || schema.format === "uuid" || schema.format === "date";
        if (!bounded) unbounded.push(path);
      }
    }
    expect(unbounded, "texts with no length limit").toEqual([]);
  });

  it("gives every number a range far inside what a database column or a calculation can hold", () => {
    const wild: string[] = [];
    for (const tool of tools) {
      for (const { path, schema } of walk(tool.inputSchema, tool.name)) {
        if (schema.type !== "number" && schema.type !== "integer") continue;
        const { minimum, maximum } = schema;
        // Zod gives a bare integer the safe-integer range; anything past a trillion is the same as no limit.
        if (minimum === undefined || maximum === undefined || Math.abs(minimum) > 1e12 || Math.abs(maximum) > 1e12) wild.push(path);
      }
    }
    expect(wild, "numbers with no real range").toEqual([]);
  });

  it("caps every list", () => {
    const open: string[] = [];
    for (const tool of tools) {
      for (const { path, schema } of walk(tool.inputSchema, tool.name)) {
        if (schema.type === "array" && schema.maxItems === undefined) open.push(path);
      }
    }
    expect(open, "lists with no maximum").toEqual([]);
  });
});

// ------------------------------------------------------- part 2: bad values

describe("bad values are refused in plain words, and nothing is written", () => {
  type Case = { tool: string; why: string; args: Record<string, unknown>; says: RegExp };
  const longName = "a".repeat(201);
  const goodItem = { product: DRILL, quantity: 1 };

  const cases: Case[] = [
    // create_order
    { tool: "create_order", why: "a customer name that is too long", args: { customer: longName, items: [goodItem] }, says: /customer is at most 200 characters/ },
    { tool: "create_order", why: "a control character in the customer", args: { customer: "Al\u0000Noor", items: [goodItem] }, says: /hidden characters/ },
    { tool: "create_order", why: "an invisible character in a product", args: { customer: AL_NOOR, items: [{ product: "Drill\u200B", quantity: 1 }] }, says: /hidden characters/ },
    { tool: "create_order", why: "no items", args: { customer: AL_NOOR, items: [] }, says: /at least one item/ },
    { tool: "create_order", why: "too many items", args: { customer: AL_NOOR, items: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) }, says: /at most 20 items/ },
    { tool: "create_order", why: "a quantity out of range", args: { customer: AL_NOOR, items: [{ ...goodItem, quantity: 10_001 }] }, says: /at most 10000/ },
    { tool: "create_order", why: "a fractional quantity", args: { customer: AL_NOOR, items: [{ ...goodItem, quantity: 1.5 }] }, says: /whole number/ },
    { tool: "create_order", why: "a quantity that is text", args: { customer: AL_NOOR, items: [{ ...goodItem, quantity: "two" }] }, says: /whole number/ },
    { tool: "create_order", why: "a date in the year 0000", args: { customer: AL_NOOR, items: [goodItem], order_date: "0000-01-01" }, says: /between 2000-01-01 and 2100-12-31/ },
    { tool: "create_order", why: "a date in the year 9999", args: { customer: AL_NOOR, items: [goodItem], order_date: "9999-12-31" }, says: /between 2000-01-01 and 2100-12-31/ },
    { tool: "create_order", why: "a date that doesn't exist", args: { customer: AL_NOOR, items: [goodItem], order_date: "2025-13-45" }, says: /must be a date written YYYY-MM-DD/ },
    { tool: "create_order", why: "an extra key (a company the model made up)", args: { customer: AL_NOOR, items: [goodItem], org_id: "org_demo" }, says: /unrecognized key/i },
    // list_orders
    { tool: "list_orders", why: "a filter that is too long", args: { customer: "a".repeat(101) }, says: /customer is at most 100 characters/ },
    { tool: "list_orders", why: "a filter with a control character", args: { product: "drill\u0007" }, says: /hidden characters/ },
    { tool: "list_orders", why: "a page size out of range", args: { limit: 0 }, says: /limit/i },
    { tool: "list_orders", why: "a cursor that isn't one", args: { cursor: "not a cursor!" }, says: /page marker isn't one Stockroom gave out/ },
    { tool: "list_orders", why: "a cursor that is far too long", args: { cursor: "A".repeat(401) }, says: /page marker isn't one Stockroom gave out/ },
    { tool: "list_orders", why: "a date range outside the accepted years", args: { from: "0001-01-01" }, says: /between 2000-01-01 and 2100-12-31/ },
    // get_sales_summary
    { tool: "get_sales_summary", why: "a group that isn't offered", args: { group_by: "everything" }, says: /group_by/i },
    { tool: "get_sales_summary", why: "a limit out of range", args: { group_by: "month", limit: 100_000 }, says: /limit/i },
    // find_products, search_sales_policy
    { tool: "find_products", why: "a query that is too short", args: { query: "ab" }, says: /query/i },
    { tool: "find_products", why: "a query that is too long", args: { query: "a".repeat(201) }, says: /query is at most 200 characters/ },
    { tool: "find_products", why: "a limit out of range", args: { query: "something for cutting", limit: 11 }, says: /limit/i },
    { tool: "search_sales_policy", why: "a question that is too long", args: { question: "a".repeat(501) }, says: /question is at most 500 characters/ },
    { tool: "search_sales_policy", why: "a question with a hidden character", args: { question: "what is the discount\u202Efor drills" }, says: /hidden characters/ },
    // add_policy_document
    { tool: "add_policy_document", why: "a document name with capitals and punctuation", args: { document: "Bad Name!", text: "A rule." }, says: /document/i },
    { tool: "add_policy_document", why: "text far over the limit", args: { document: "discounts", text: "x".repeat(40_001) }, says: /at most 40000 characters/ },
    { tool: "add_policy_document", why: "text with a control character", args: { document: "discounts", text: "A rule.\u0000" }, says: /hidden characters/ },
    // update_company_playbook
    { tool: "update_company_playbook", why: "a target a numeric(14,2) column can't hold", args: { monthly_revenue_target: 1e12 }, says: /monthly_revenue_target/i },
    { tool: "update_company_playbook", why: "a target with fractions of a cent", args: { monthly_revenue_target: 100.001 }, says: /monthly_revenue_target/i },
    { tool: "update_company_playbook", why: "terms with a control character", args: { product_terms: "Net 30\u0000" }, says: /product terms can't contain hidden characters/ },
    // update_company_settings
    { tool: "update_company_settings", why: "a month that doesn't exist", args: { fiscal_year_start_month: 13 }, says: /fiscal_year_start_month|month/i },
    { tool: "update_company_settings", why: "a threshold far too large", args: { sales_threshold: 1e12 }, says: /sales_threshold|threshold/i },
    // reports and imports: ids and years
    { tool: "start_sales_report", why: "a year that isn't one", args: { year: 0 }, says: /year/i },
    { tool: "start_sales_report", why: "a year that is text", args: { year: "last year" }, says: /year/i },
    { tool: "approve_report", why: "a report id that isn't an id", args: { report_id: "not-a-uuid" }, says: /report we recognise/ },
    { tool: "cancel_sales_report", why: "a report id that isn't an id", args: { report_id: "1; DROP TABLE orders" }, says: /report we recognise/ },
    { tool: "get_import_status", why: "an import id that isn't an id", args: { import_id: "nope" }, says: /import ID we recognise/ },
    // members
    { tool: "invite_member", why: "an email that isn't one", args: { email: "not an email", role: "member" }, says: /email must be an email address/ },
    { tool: "remove_member", why: "an email that is far too long", args: { email: `${"a".repeat(250)}@example.com` }, says: /at most 254 characters/ },
    { tool: "invite_member", why: "a role that isn't offered", args: { email: "new@example.com", role: "owner" }, says: /role must be/ },
  ];

  const present = (tool: string) => tools.some((t) => t.name === tool);

  it.each(cases)("$tool refuses $why", async ({ tool, args, says }) => {
    expect(present(tool), `the ${tool} tool exists`).toBe(true);
    const before = await counts();
    // callRaw: a refusal must come from the input check, before any confirmation question is asked.
    const reply = await callRaw(tool, args);
    expect(refused(reply), JSON.stringify(reply.body)).toBe(true);
    const words = refusalOf(reply);
    expect(words).toMatch(says);
    // Plain words, not the validator's own: no schema paths, no raw JSON, no stack.
    expect(words).not.toMatch(/ZodError|\$\.|at Object\.|\bundefined\b/);
    expect(await counts()).toEqual(before);
  });

  it("answers every tool call with an unknown key by naming the key, so the model can fix it", async () => {
    for (const tool of tools) {
      const reply = await callRaw(tool.name, { __not_an_argument__: 1 });
      expect(refused(reply), tool.name).toBe(true);
      expect(refusalOf(reply), tool.name).toMatch(/unrecognized key|__not_an_argument__/i);
    }
  });
});

// ------------------------------------------------------ part 3: the rest

describe("the request itself is bounded", () => {
  // No Content-Length is sent, so this is the path for a body of unknown size: it is read only up to the limit.
  // (A request that declares a size over the limit is refused before a byte is read: src/limits.ts.)
  const post = (body: BodyInit) =>
    exports.default!.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
      },
      body,
    });

  it("refuses a body over the limit before reading it, with a plain 413", async () => {
    const response = await post("x".repeat(MAX_MCP_BODY_BYTES + 1));
    expect(response.status).toBe(413);
    const body = (await response.json()) as { error: { message: string } };
    expect(body.error.message).toBe(TOO_LARGE_MESSAGE);
  });

  it("refuses an argument tree with more than 200 elements, even though no single value is too big", async () => {
    // 100 items is over the 20 the tool allows, but the SDK's element count refuses it first, cheaply.
    const items = Array.from({ length: 100 }, () => ({ product: DRILL, quantity: 1 }));
    const reply = await callRaw("create_order", { customer: AL_NOOR, items });
    expect(refused(reply)).toBe(true);
    expect(refusalOf(reply)).toMatch(/200 elements/);
  });
});

describe("confirmation answers are bounded", () => {
  const OVERSIZED = /far larger than a real confirmation/;

  it("refuses a requestState that is far too long, without opening it", async () => {
    const reply = await callRaw(
      "remove_member",
      { email: "someone@example.com" },
      { requestState: "x".repeat(5000), inputResponses: { confirm: { action: "accept", content: { confirm_word: "REMOVE" } } } },
    );
    expect(refused(reply)).toBe(true);
    expect(refusalOf(reply)).toMatch(OVERSIZED);
  });

  it("refuses an answer with far more entries than the one question", async () => {
    const answers = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, { action: "accept" }]));
    const reply = await callRaw("remove_member", { email: "someone@example.com" }, { requestState: "short", inputResponses: answers });
    expect(refused(reply)).toBe(true);
    expect(refusalOf(reply)).toMatch(OVERSIZED);
  });

  it("refuses a confirmation token of any length: no tool has that argument any more", async () => {
    for (const token of ["a", "a".repeat(4001)]) {
      const reply = await callRaw("remove_member", { email: "someone@example.com", confirmation_token: token });
      expect(refused(reply)).toBe(true);
      expect(refusalOf(reply)).toMatch(/confirmation_token/);
    }
    expect(tools.filter((t) => "confirmation_token" in (t.inputSchema.properties ?? {})).map((t) => t.name)).toEqual([]);
  });
});

describe("events/* and tasks/update are bounded", () => {
  const FINAL = { extensions: { "io.modelcontextprotocol/events": {} } };
  const long = `https://hooks.example.com/${"a".repeat(2100)}`;

  it("refuses a webhook address over 2048 characters on subscribe and on unsubscribe", async () => {
    const subscribe = await postRpc("events/subscribe", { name: "order.created", delivery: { mode: "webhook", url: long, secret: "whsec_x" } }, "order.created", admin.accessToken, FINAL);
    expect(subscribe.body.error, JSON.stringify(subscribe.body)).toBeDefined();
    expect(JSON.stringify(subscribe.body.error)).toMatch(/2048/);
    const unsubscribe = await postRpc("events/unsubscribe", { name: "order.created", delivery: { url: long } }, "order.created", admin.accessToken, FINAL);
    expect(unsubscribe.body.error, JSON.stringify(unsubscribe.body)).toBeDefined();
    expect(JSON.stringify(unsubscribe.body.error)).toMatch(/2048/);
  });

  it("refuses a webhook secret that is far too long", async () => {
    const reply = await postRpc(
      "events/subscribe",
      { name: "order.created", delivery: { mode: "webhook", url: "https://hooks.example.com/a", secret: "s".repeat(201) } },
      "order.created",
      admin.accessToken,
      FINAL,
    );
    expect(reply.body.error).toBeDefined();
  });

  it("refuses a tasks/update with far more answers than the question asked", async () => {
    const taskId = crypto.randomUUID();
    const answers = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, { action: "accept" }]));
    const reply = await postRpc("tasks/update", { taskId, inputResponses: answers }, taskId, admin.accessToken, TASKS);
    expect(reply.body.error?.message).toMatch(/far more answers than the report asked for/);
  });

  it("refuses an events/stream body over 64,000 bytes without parsing it", async () => {
    const response = await exports.default!.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "events/stream",
        "Mcp-Name": "order.created",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/stream", params: { name: "order.created", pad: "x".repeat(70_000) } }),
    });
    expect(response.status).toBe(400);
  });
});

describe("a CSV over any limit is refused, and nothing is imported", () => {
  const csv = (...lines: string[]) => [HEADER, ...lines].join("\n");
  const row = (n: number, product = DRILL) => `IMP-LIM-${String(n).padStart(4, "0")},2024-03-05,${AL_NOOR},${product},1,80.00`;

  const cases: { why: string; body: () => string; says: RegExp }[] = [
    { why: "more rows than the limit", body: () => csv(...Array.from({ length: MAX_ROWS + 1 }, (_, i) => row(i + 1))), says: new RegExp(`takes up to ${MAX_ROWS}`) },
    { why: "a cell longer than the limit", body: () => csv(row(1, "p".repeat(MAX_CELL + 1))), says: /Row 1/ },
    { why: "a control character in a cell", body: () => csv(row(1, "Cordless\u0007Drill")), says: /line break or a hidden character/ },
    { why: "an invisible character in an order number", body: () => csv(`IMP-\u200B1,2024-03-05,${AL_NOOR},${DRILL},1,80.00`), says: /hidden character in a value/ },
    { why: "bytes over the limit", body: () => csv(...Array.from({ length: 400 }, (_, i) => row(i + 1, `${DRILL} ${"p".repeat(190)}`))), says: /limit is about 64 KB/ },
    { why: "a header that isn't the header", body: () => `order_no,price\nIMP-1,1`, says: /first line of the file must be exactly these column names/ },
  ];

  it.each(cases)("refuses $why", async ({ body, says }) => {
    const before = await counts();
    const reply = await callRaw("bulk_import_orders", { csv: body() });
    expect(refused(reply), JSON.stringify(reply.body).slice(0, 300)).toBe(true);
    expect(refusalOf(reply)).toMatch(says);
    expect(await counts()).toEqual(before);
  });
});
