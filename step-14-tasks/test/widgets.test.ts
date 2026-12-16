import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoCompany } from "../db/seed";
import type { OrderFormChoices } from "../src/sales/order-form";
import type { OrderPage, SalesSummary } from "../src/sales/orders";
import { withOwnerDb } from "./db";
import { callToolAs, orgIdOf, postRpc, rpc } from "./helpers";
import { type SignedInUser, signInWithOAuth } from "./oauth";

// The three widgets: each tool points at a ui:// resource, each resource is one
// self-contained HTML file, and the order form reads through open_order_form but
// writes only through create_order, which checks the caller's company on every call.

const ORDERS_TABLE = "ui://stockroom/orders-table.html";
const SALES_CHART = "ui://stockroom/sales-chart.html";
const ORDER_FORM = "ui://stockroom/order-form.html";
const TASK_STATUS = "ui://stockroom/task-status.html";

type Tool = { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean }; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };
type Resource = { uri: string; mimeType?: string };
type Read = { contents: { uri: string; mimeType?: string; text?: string }[] };

describe("OrdersTable widget", () => {
  it("links list_orders to the ui:// resource, and leaves the other tools alone", async () => {
    const { tools } = await rpc<{ tools: Tool[] }>("tools/list", {});
    const listOrders = tools.find((t) => t.name === "list_orders");
    expect(listOrders?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE);
    // Older hosts read this key instead.
    expect(listOrders?._meta?.["ui/resourceUri"]).toBe(ORDERS_TABLE);
    expect(tools.find((t) => t.name === "create_order")?._meta?.ui).toBeUndefined();
  });

  it("lists the resource as an MCP App", async () => {
    const { resources } = await rpc<{ resources: Resource[] }>("resources/list", {});
    expect(resources.find((r) => r.uri === ORDERS_TABLE)?.mimeType).toBe("text/html;profile=mcp-app");
  });

  it("serves a self-contained page: no outside scripts, styles or images, and no company data", async () => {
    const { contents } = await rpc<Read>("resources/read", { uri: ORDERS_TABLE }, ORDERS_TABLE);
    const [page] = contents;
    expect(page?.mimeType).toBe("text/html;profile=mcp-app");
    const html = page?.text ?? "";
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    expect(html).not.toMatch(/<img[^>]*\ssrc=["']?https?:/i);
    // Static file: the same for every company. Sample data never gets baked in.
    expect(html).not.toContain("SO-2025-");
  });
});

type Result<T> = { isError?: boolean; content: { text: string }[]; structuredContent?: T };
const call = <T>(who: SignedInUser, name: string, args: Record<string, unknown> = {}) =>
  callToolAs(who.accessToken, name, args) as unknown as Promise<Result<T>>;

describe("SalesChart and OrderForm widgets", () => {
  let user: SignedInUser;
  let stranger: SignedInUser;

  beforeAll(async () => {
    user = await signInWithOAuth("widgets@example.com");
    stranger = await signInWithOAuth("widgets-stranger@example.com"); // a company with no data
    const seeded = await withOwnerDb(async (db) => copyDemoCompany(db, await orgIdOf(user.userId)));
    expect(seeded).toMatchObject({ copied: true });
  });

  it("links get_sales_summary and open_order_form to their widgets, and open_order_form only reads", async () => {
    const { tools } = await rpc<{ tools: Tool[] }>("tools/list", {});
    const byName = (n: string) => tools.find((t) => t.name === n);
    expect(byName("get_sales_summary")?._meta?.ui?.resourceUri).toBe(SALES_CHART);
    expect(byName("open_order_form")?._meta?.ui?.resourceUri).toBe(ORDER_FORM);
    expect(byName("open_order_form")?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // The write has no widget of its own: the form calls it through the host.
    expect(byName("create_order")?._meta?.ui).toBeUndefined();
    expect(byName("create_order")?.annotations?.readOnlyHint).toBe(false);
  });

  it("serves both widgets as self-contained pages", async () => {
    for (const uri of [SALES_CHART, ORDER_FORM]) {
      const { contents } = await rpc<Read>("resources/read", { uri }, uri);
      const html = contents[0]?.text ?? "";
      expect(contents[0]?.mimeType, uri).toBe("text/html;profile=mcp-app");
      expect(html, uri).toMatch(/^<!doctype html>/i);
      expect(html, uri).not.toMatch(/<script[^>]*\ssrc=/i);
      expect(html, uri).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    }
  });

  it("keeps the chart payload to aggregated totals", async () => {
    const r = await call<SalesSummary>(user, "get_sales_summary", { group_by: "month" });
    expect(r.isError).toBeFalsy();
    const rows = r.structuredContent!.rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(25);
    expect(r.structuredContent!.columns).not.toContain("order_no");
    // The text summary is still there for hosts without widgets.
    expect(r.content[0]?.text).toContain("Sales by month");
  });

  it("opens the form with only the caller's company's customers and products, and saves nothing", async () => {
    const before = await call<OrderPage>(user, "list_orders", { limit: 1 });
    const form = await call<OrderFormChoices>(user, "open_order_form");
    expect(form.isError).toBeFalsy();
    expect(form.structuredContent!.customers.length).toBeGreaterThan(0);
    expect(form.structuredContent!.customers.length).toBeLessThanOrEqual(50);
    expect(form.structuredContent!.products.length).toBeGreaterThan(0);
    expect(form.structuredContent!.products.length).toBeLessThanOrEqual(50);

    const empty = await call<OrderFormChoices>(stranger, "open_order_form");
    expect(empty.structuredContent).toMatchObject({ customers: [], products: [], totals: { customers: 0, products: 0 } });

    const after = await call<OrderPage>(user, "list_orders", { limit: 1 });
    expect(after.structuredContent!.matching.orders).toBe(before.structuredContent!.matching.orders);
  });

  it("checks the company on create_order when the form (or anyone) calls it", async () => {
    const form = await call<OrderFormChoices>(user, "open_order_form");
    const customer = form.structuredContent!.customers[0]!;
    const product = form.structuredContent!.products[0]!;
    const args = { customer: customer.email, items: [{ product: product.name, quantity: 2 }] };

    // Another company can't order for this company's customer: it isn't found there.
    const refused = await call<unknown>(stranger, "create_order", args);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toContain("No order was created");

    // Without a valid token the server refuses before the tool runs.
    const noToken = await postRpc("tools/call", { name: "create_order", arguments: args }, "create_order", "not-a-token");
    expect(noToken.status).toBeGreaterThanOrEqual(400);
    expect(noToken.body.result).toBeUndefined();

    // The right company can, and the order lands in its list only.
    const before = (await call<OrderPage>(user, "list_orders", { limit: 1 })).structuredContent!.matching.orders;
    const ok = await call<{ order_no: string }>(user, "create_order", args);
    expect(ok.isError).toBeFalsy();
    const after = (await call<OrderPage>(user, "list_orders", { limit: 1 })).structuredContent!.matching.orders;
    expect(after).toBe(before + 1);
    const theirs = await call<OrderPage>(stranger, "list_orders", { limit: 5 });
    expect(theirs.structuredContent!.orders).toEqual([]);
  });
});

describe("TaskStatus widget", () => {
  it("is the widget for generate_sales_report, get_report_status and cancel_sales_report, and no other tool", async () => {
    const { tools } = await rpc<{ tools: Tool[] }>("tools/list", {});
    for (const name of ["generate_sales_report", "get_report_status", "cancel_sales_report"]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?._meta?.ui?.resourceUri, name).toBe(TASK_STATUS);
      expect(tool?._meta?.["ui/resourceUri"], name).toBe(TASK_STATUS);
    }
    // approve_report stays a plain tool: approving is a decision made in the chat, not a button.
    expect(tools.find((t) => t.name === "approve_report")?._meta?.ui).toBeUndefined();
    expect(tools.find((t) => t.name === "get_report_status")?.annotations?.readOnlyHint).toBe(true);
  });

  it("serves a self-contained page that has a plain-words state for every way a report can go", async () => {
    const { resources } = await rpc<{ resources: Resource[] }>("resources/list", {});
    expect(resources.find((r) => r.uri === TASK_STATUS)?.mimeType).toBe("text/html;profile=mcp-app");

    const { contents } = await rpc<Read>("resources/read", { uri: TASK_STATUS }, TASK_STATUS);
    const html = contents[0]?.text ?? "";
    expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).not.toMatch(/<script[^>]*\ssrc=/i);
    expect(html).not.toMatch(/<link[^>]*rel=["']?stylesheet/i);
    for (const heading of [
      "Building the report",
      "Waiting for your confirmation",
      "Built, waiting for approval",
      "Report published",
      "Report cancelled",
      "Report stopped",
      "Needs your OK first",
    ]) {
      expect(html, heading).toContain(heading);
    }
    // Static file: the same for every company, with no report data baked in.
    expect(html).not.toContain("SO-2025-");
  });
});
