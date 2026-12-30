import { createMcpHandler } from "agents/mcp/server";
import { auditRefusal } from "./audit";
import { abuseLimit } from "./auth/abuse";
import { createAuth } from "./auth/auth";
import { ConfigError, withStores } from "./db/stores";
import { guardMcp } from "./auth/guard";
import { isPagePath, renderPage } from "./auth/pages";
import { APPROVE_PATH, handleApproval } from "./confirm/page";
import { handleEventMessage, isEventWork } from "./events/consumer";
import { isStreamRequest, serveEventStream } from "./events/stream";
import { handleImportBatch } from "./imports/consumer";
import { MAX_MCP_BODY_BYTES, tooLargeResponse, withinLimit } from "./limits";
import { createServer } from "./server";
import { safeConsole } from "./observability";

// A Durable Object class must be exported from the Worker's entry module.
export { UserState } from "./state/user-state";
// So must a Workflow class: SalesReportWorkflow is declared in cloudflare.config.ts and bound as SALES_REPORT.
export { SalesReportWorkflow } from "./reports/workflow";

const MCP_ROUTE = "/mcp";

// Built once when the Worker starts. That is safe because the handler holds no
// request data: it calls createServer() to get a fresh server for every request.
const mcpHandler = createMcpHandler(() => createServer(), { route: MCP_ROUTE });

const AUTH_FAILED_MESSAGE = "Something went wrong on our side. Nothing was changed. Please try again in a moment.";

/** A broken setup (src/db/stores.ts) gets one plain sentence; the log has already named what is wrong. */
function setupFailure(error: unknown): Response {
  if (!(error instanceof ConfigError)) throw error;
  return Response.json({ error: "server_error", error_description: error.message, message: error.message }, { status: 500 });
}

/**
 * Better Auth's answer, with one change: a failure on its side (an exception or any 5xx) is replaced by a plain
 * sentence. Its own text can name a table, a key or a library's internals, and a person or a client has no use
 * for it (SECURITY.md R8). Only the status and a code reach the log. Its normal answers, including a wrong
 * password or an expired link, are passed on untouched.
 */
async function authResponse(request: Request, env: Env): Promise<Response> {
  const failed = (status: number, code: string): Response => {
    safeConsole.error(JSON.stringify({ event: "auth_error", status, code }));
    return Response.json({ error: "server_error", error_description: AUTH_FAILED_MESSAGE, message: AUTH_FAILED_MESSAGE }, { status: 500 });
  };
  let response: Response;
  try {
    response = await createAuth(env).handler(request);
  } catch (error) {
    return failed(500, error instanceof Error ? error.name : "unknown");
  }
  if (response.status < 500) return response;
  void response.body?.cancel().catch(() => {});
  return failed(response.status, "upstream_5xx");
}

async function route(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      // Refuse an oversized body before the guard or the SDK read it (SECURITY.md R7).
      const sized = await withinLimit(request, MAX_MCP_BODY_BYTES);
      if (!sized) {
        auditRefusal({ status: 413, reason: "too_large" });
        return tooLargeResponse();
      }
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
      // Registering a client and signing up are capped first (SECURITY.md R9); over a cap, nothing reaches Better Auth.
      const limited = await abuseLimit(request, env);
      if (limited) return limited;
      return authResponse(request, env);
    }

    // Where a person approves an action when their AI app can't show a form. It checks the method and the session itself.
    if (pathname === APPROVE_PATH) return handleApproval(request, env);

    // The sign-in, company and consent pages the OAuth flow redirects to.
    if (isPagePath(pathname) && request.method === "GET") {
      return renderPage(pathname);
    }

    return new Response("There is nothing at this address. To connect Stockroom to your AI app, add /mcp to the end of this site's address.", {
      status: 404,
    });
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    return withStores(env, (work) => ctx.waitUntil(work), (stores) => route(request, stores)).catch(setupFailure);
  },

  // The queue consumer: the same Worker that serves /mcp also receives the
  // order-imports queue and its dead-letter queue (cloudflare.config.ts).
  // From step 15 the same queues also carry events, told apart by `kind`.
  async queue(batch, env, ctx): Promise<void> {
    await withStores(env, (work) => ctx.waitUntil(work), async (stores) => {
      for (const message of batch.messages) {
        if (isEventWork(message.body)) await handleEventMessage(message, batch.queue, stores);
        else await handleImportBatch({ queue: batch.queue, messages: [message] }, stores);
      }
    });
  },
} satisfies ExportedHandler<Env>;
