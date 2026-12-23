import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerBulkImportOrders } from "./tools/bulk-import-orders";
import { registerGetImportStatus } from "./tools/get-import-status";
import { registerApproveReport } from "./tools/approve-report";
import { registerGetReportStatus } from "./tools/get-report-status";
import { registerStartSalesReport } from "./tools/start-sales-report";
import { registerGenerateSalesReport } from "./tools/generate-sales-report";
import { registerCancelSalesReport } from "./tools/cancel-sales-report";
import { registerTaskHandlers } from "./tasks/handlers";
import { registerEventHandlers } from "./events/handlers";
import { registerListRecentEvents } from "./tools/list-recent-events";
import { registerCreateOrder } from "./tools/create-order";
import { registerAddToDraft } from "./tools/add-to-draft";
import { registerViewDraft } from "./tools/view-draft";
import { registerClearDraft } from "./tools/clear-draft";
import { registerSubmitDraft } from "./tools/submit-draft";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetCompanySettings } from "./tools/get-company-settings";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerFindProducts } from "./tools/find-products";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerListOrders } from "./tools/list-orders";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerRemoveMember } from "./tools/remove-member";
import { registerUpdateCompanySettings } from "./tools/update-company-settings";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { skillsExtension } from "./skills/extension";
import { registerWidgetResources } from "./widgets/resources";

/**
 * Builds a brand-new MCP server for one request.
 *
 * The handler in index.ts calls this on every request, so no request ever
 * sees another request's server or state. Tools are registered here, never
 * at module level.
 *
 * The factory gets no `env` argument, so the bindings come from
 * `cloudflare:workers` and are passed to each tool. They are handles to
 * Cloudflare services and secrets, not data: business data lives in Neon and
 * sign-in data in D1.
 *
 * The KV notes from steps 2 to 4 are gone. The sales tools accept no SQL:
 * the model picks a named question or gives values, and every query is fixed
 * in src/sales/ and runs inside forTenant, scoped to the caller's company.
 * Five are read-only; create_order is the one write.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-16",
      version: "0.1.0",
    },
    // The SDK counts every array element and object member in a tools/call's arguments and refuses more than
    // this before the arguments are validated, so a payload of thousands of tiny keys costs almost nothing.
    // The largest real call, create_order with 20 items, has about 70.
    { maxToolInputElements: 200 },
  );

  // The ui:// widgets that tools point to (MCP Apps).
  registerWidgetResources(server);

  registerListCompanyMembers(server, env);
  registerDescribeSchema(server, env);
  registerAnswerBusinessQuestion(server, env);
  registerCompareDesigns(server, env);
  registerListOrders(server, env);
  registerGetSalesSummary(server, env);
  registerCreateOrder(server, env);
  registerOpenOrderForm(server, env);

  // The draft order, kept in the caller's own UserState Durable Object (step 11).
  registerAddToDraft(server, env);
  registerViewDraft(server, env);
  registerClearDraft(server, env);
  registerSubmitDraft(server, env);

  // The company tools: the caller's own memberships, the company's settings
  // (Neon, cached in KV) and its members (D1, admins only).
  registerListMyCompanies(server, env);
  registerGetCompanySettings(server, env);
  registerUpdateCompanySettings(server, env);
  registerUpdateCompanyPlaybook(server, env);
  registerInviteMember(server, env);
  registerRemoveMember(server, env);

  // Search by meaning over the company's own policies and product descriptions.
  registerSearchSalesPolicy(server, env);
  registerFindProducts(server, env);
  registerAddPolicyDocument(server, env);

  // Step 12: background imports through the order-imports queue.
  registerBulkImportOrders(server, env);
  registerGetImportStatus(server, env);

  // Step 13: the year-end sales report, a durable Cloudflare Workflow (src/reports/).
  registerStartSalesReport(server, env);
  registerGetReportStatus(server, env);
  registerApproveReport(server, env);

  // Step 14: the same Workflow as an MCP task (Tasks extension). Clients without
  // Tasks support get a report_id and keep using the step 13 tools above, plus
  // cancel_sales_report, the fallback for tasks/cancel.
  registerGenerateSalesReport(server, env);
  registerCancelSalesReport(server, env);
  registerTaskHandlers(server, env);

  // Step 15: events/list, poll, subscribe and unsubscribe (Events extension). events/stream is routed in index.ts.
  registerEventHandlers(server, env);
  // The fallback for apps without the Events extension: the same events, read by a tool.
  registerListRecentEvents(server, env);

  // Skills over MCP: the shared monthly-sales-review skill (skills/ folder).
  skillsExtension.attach(server);

  return server;
}
