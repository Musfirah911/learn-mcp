import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth/auth";
import { guardMcp } from "./auth/guard";
import { isPagePath, renderPage } from "./auth/pages";
import { createServer } from "./server";

const MCP_ROUTE = "/mcp";

// Built once when the Worker starts. That is safe because the handler holds no
// request data: it calls createServer() to get a fresh server for every request.
//
// The handler also owns the open subscriptions/listen streams, so list-changed
// notifications go through its notify controls. The arrow function reads
// mcpHandler only when a tool calls it, long after this line has run.
const mcpHandler = createMcpHandler(
  () => createServer(() => mcpHandler.notify.resourcesChanged()),
  { route: MCP_ROUTE },
);

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_ROUTE) {
      // Every /mcp request needs a valid access token. The guard checks it,
      // looks up the caller's current role, and passes who they are on to the
      // tools as authInfo (read in a tool with requireIdentity(ctx)).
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

    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
