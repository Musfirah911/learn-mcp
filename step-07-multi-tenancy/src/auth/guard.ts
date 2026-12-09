import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { runAsTenant } from "../tenant/context";
import { resolveTenant } from "../tenant/resolve";
import { type AuthEnv, createAuth, mcpResource } from "./auth";

type GuardEnv = AuthEnv & { AUTH_DB: D1Database };

/**
 * Lets a request through to /mcp only with a valid access token.
 *
 * requireMcpAuth (from @better-auth/mcp) does the token checks: a JWT signed
 * by our own keys, issued by us, for our /mcp resource (the audience), and not
 * expired. Without a valid token it answers 401 with a WWW-Authenticate header
 * whose resource_metadata points at /.well-known/oauth-protected-resource:
 * that header is how Claude and ChatGPT find out where to sign the user in.
 *
 * After that, the tenant module turns the token into this request's tenant
 * context (company, user, current role, tier and a request ID). It re-checks
 * membership on every request, so a removed or demoted user loses access on
 * their next call even though their token is still valid.
 */
export function guardMcp(
  env: GuardEnv,
  request: Request,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): Promise<Response> {
  const resource = mcpResource(env);

  const protectedHandler = requireMcpAuth(
    createAuth(env),
    async (req, claims) => {
      const tenant = await resolveTenant(env.AUTH_DB, claims);
      if ("refused" in tenant) {
        return forbidden(
          tenant.refused === "no_company_claim"
            ? "This token doesn't name a user and a company. Disconnect the app and connect it again."
            : "You are not a member of this company any more. Ask an admin to add you, then reconnect.",
        );
      }

      const authInfo: AuthInfo = {
        token: bearerToken(req),
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: tenant,
      };
      // Also keep the context for this request's context-free callbacks.
      return runAsTenant(tenant, () => serve(req, authInfo));
    },
    { resource },
  );

  return protectedHandler(request);
}

function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  return header.replace(/^(Bearer|DPoP)\s+/i, "");
}

/** 403: the token is fine, but this user may not use this company's data. */
function forbidden(message: string): Response {
  return Response.json({ error: "forbidden", error_description: message }, { status: 403 });
}
