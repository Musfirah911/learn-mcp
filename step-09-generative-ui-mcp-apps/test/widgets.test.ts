import { describe, expect, it } from "vitest";
import { rpc } from "./helpers";

// The orders table widget: list_orders points at a ui:// resource, and the resource
// is one self-contained HTML file.

const ORDERS_TABLE = "ui://stockroom/orders-table.html";

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };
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
