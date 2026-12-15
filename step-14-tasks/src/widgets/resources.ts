import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
// Built by `npm run build:widgets` (React, CSS and JS inlined into one file each).
import orderFormHtml from "../../widgets/dist/order-form.html?raw";
import ordersTableHtml from "../../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../../widgets/dist/sales-chart.html?raw";
import taskStatusHtml from "../../widgets/dist/task-status.html?raw";

// The widget files are static: they hold no company data, so every company gets the
// same HTML. Data reaches a widget only through tool results and callServerTool,
// which both go through /mcp, the guard and row-level security.
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";

const widgets = [
  { name: "Orders table", uri: ORDERS_TABLE_URI, html: ordersTableHtml },
  { name: "Sales chart", uri: SALES_CHART_URI, html: salesChartHtml },
  { name: "Order form", uri: ORDER_FORM_URI, html: orderFormHtml },
  { name: "Task status", uri: TASK_STATUS_URI, html: taskStatusHtml },
];

export function registerWidgetResources(server: McpServer): void {
  for (const { name, uri, html } of widgets) {
    // Everything is inlined, so no _meta.ui.csp: the default blocks all outside domains.
    registerAppResource(server, name, uri, { description: `${name} widget` }, async () => ({
      contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: html }],
    }));
  }
}
