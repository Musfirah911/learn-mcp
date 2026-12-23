import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth/auth";
import { guardMcp } from "./auth/guard";
import { isPagePath, renderPage } from "./auth/pages";
import { handleEventMessage, isEventWork } from "./events/consumer";
import { isStreamRequest, serveEventStream } from "./events/stream";
import { handleImportBatch } from "./imports/consumer";
import { MAX_MCP_BODY_BYTES, tooLargeResponse, withinLimit } from "./limits";
import { createServer } from "./server";

// A Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./state/user-state";
// So must a Workflow class: SalesReportWorkflow is declared in cloudflare.config.ts and bound as SALES_REPORT.
export { SalesReportWorkflow } from "./reports/workflow";

const MCP_ROUTE = "/mcp";

// Built once when the Worker starts. That is safe because the handler holds no
// request data: it calls createServer() to get a fresh server for every request.
const mcpHandler = createMcpHandler(() => createServer(), { route: MCP_ROUTE });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      // Refuse an oversized body before the guard or the SDK read it (SECURITY.md R7).
      const sized = await withinLimit(request, MAX_MCP_BODY_BYTES);
      if (!sized) return tooLargeResponse();
      request = sized;

      // Every /mcp request needs a valid access token. The guard checks it,
      // resolves the tenant context (company, user, current role, tier), and
      // passes it on as authInfo. Tools receive it through registerTenantTool.
      if (isStreamRequest(request)) {
        // Push delivery (step 15) answers with a long stream, which the MCP handler doesn't offer.
        return guardMcp(env, request, (req, authInfo) => serveEventStream(req, authInfo), { cachedPlacement: true });
      }
      return guardMcp(env, request, (req, authInfo) => mcpHandler.fetch(req, { authInfo }));
    }

    // Better Auth's API (sign-in, OAuth authorize, token, register, JWKS) and the
    // discovery documents clients read after a 401:
    //   /.well-known/oauth-protected-resource   which auth server protects /mcp
    //   /.well-known/oauth-authorization-server  where to authorize and get tokens
    //   /.well-known/openid-configuration        the same, for OpenID clients
    // Better Auth answers the /.well-known paths itself, so we just pass them on.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return createAuth(env).handler(request);
    }

    // The sign-in, company and consent pages the OAuth flow redirects to.
    if (isPagePath(pathname) && request.method === "GET") {
      return renderPage(pathname);
    }

    return new Response("There is nothing at this address. To connect Stockroom to your AI app, add /mcp to the end of this site's address.", {
      status: 404,
    });
  },

  // The queue consumer: the same Worker that serves /mcp also receives the
  // order-imports queue and its dead-letter queue (cloudflare.config.ts).
  // From step 15 the same queues also carry events, told apart by `kind`.
  async queue(batch, env): Promise<void> {
    for (const message of batch.messages) {
      if (isEventWork(message.body)) await handleEventMessage(message, batch.queue, env);
      else await handleImportBatch({ queue: batch.queue, messages: [message] }, env);
    }
  },
} satisfies ExportedHandler<Env>;
