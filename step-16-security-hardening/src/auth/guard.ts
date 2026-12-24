import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { auditRefusal, userActor } from "../audit";
import { runAsTenant } from "../tenant/context";
import { type ResolveEnv, type TenantRefusal, resolveTenant } from "../tenant/resolve";
import { type AuthEnv, ORG_CLAIM, createAuth, mcpResource } from "./auth";
import { RESOURCE_SCOPES } from "./scopes";

type GuardEnv = AuthEnv & ResolveEnv & { SETTINGS_CACHE: KVNamespace };

/**
 * Lets a request through to /mcp only with a valid access token.
 *
 * requireMcpAuth (from @better-auth/mcp) does the token checks: a JWT signed
 * by our own keys (signature), issued by us (issuer = this server's Better
 * Auth), made for this server only (audience = our /mcp URL, so a token for
 * another server, or another step sharing these keys, is refused), and not
 * expired. Without a valid token it answers 401 with a WWW-Authenticate header
 * whose resource_metadata points at /.well-known/oauth-protected-resource:
 * that header is how Claude and ChatGPT find out where to sign the user in.
 * Its `scope` parameter lists the scopes a client should ask for (src/auth/scopes.ts).
 *
 * The 401 body is then reworded in plain language (SECURITY.md section 7).
 *
 * After that, the tenant module turns the token into this request's tenant
 * context (company, user, current role, tier and a request ID). It re-checks
 * membership on every request, so a removed or demoted user loses access on
 * their next call even though their token is still valid.
 *
 * What the scopes check, and where: each tool names the scope it needs
 * (registerTenantTool), and the MCP SDK answers 403 before the tool runs when
 * the token lacks it. That is the app's permission. The user's own permission,
 * their role in the company, is not in the token: the tenant module reads it
 * from D1 on every request and each admin tool checks it.
 *
 * The user's token goes no further than this function. authInfo.token is left
 * empty, so no handler can pass it on to another service (MCP best practices,
 * "Token Passthrough"): nothing here needs it after the checks above.
 *
 * `cachedPlacement` is true only for events/stream (index.ts): where the
 * company's data lives may then come from KV. Membership never does.
 */
export async function guardMcp(
  env: GuardEnv,
  request: Request,
  serve: (request: Request, authInfo: AuthInfo) => Promise<Response>,
  { cachedPlacement = false } = {},
): Promise<Response> {
  const resource = mcpResource(env);

  const auth = createAuth(env);
  const protectedHandler = requireMcpAuth(
    auth,
    async (req, claims) => {
      const tenant = await resolveTenant(env, claims, cachedPlacement ? env.SETTINGS_CACHE : undefined);
      if ("refused" in tenant) {
        // The token is valid, so who it is for is known: one audit line, with the person and company from the
        // verified claims and a fixed reason (SECURITY.md R14).
        const who = claims.sub;
        const company = claims[ORG_CLAIM];
        auditRefusal({
          status: 403,
          reason: tenant.refused,
          ...(typeof who === "string" ? { actor: userActor(who) } : {}),
          ...(typeof company === "string" ? { orgId: company } : {}),
        });
        return forbidden(REFUSALS[tenant.refused]);
      }

      const authInfo: AuthInfo = {
        // Required by the type, but never filled in: see the note above.
        token: "",
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: tenant,
      };
      // Also keep the context for this request's context-free callbacks.
      return runAsTenant(tenant, () => serve(req, authInfo));
    },
    // challengeScopes only tells a client which scopes to ask for when it signs in.
    // It doesn't make any scope required: each tool says which one it needs.
    { resource, challengeScopes: RESOURCE_SCOPES },
  );

  const response = await protectedHandler(request);
  if (response.status !== 401) return response;
  // The same issuer requireMcpAuth expects: Better Auth's own base URL.
  const issuer = (await auth.$context).baseURL;
  return plainUnauthorized(response, request, { issuer, audience: resource });
}

const REFUSALS: Record<TenantRefusal, string> = {
  no_company_claim:
    "We couldn't tell which person and company this connection is for, so nothing was opened. Disconnect the app and connect it again.",
  not_a_member:
    "You are not a member of this company any more, so you can't use its sales data. Ask an admin of the company to add you again, then disconnect and reconnect the app.",
  not_onboarded:
    "This company isn't set up on Stockroom yet, so there is no sales data to open. Ask Stockroom support to finish setting it up.",
  misconfigured:
    "This company's data can't be reached right now because its setup has a problem. It is not caused by anything you did. Ask Stockroom support to fix it.",
};

/** 401, no token or one that has expired (and, to be safe, any token we can't read). */
export const EXPIRED_MESSAGE = "Your connection to Stockroom has expired. Please reconnect the app and sign in again.";
/** 401, a token made for another service: its audience or issuer isn't this server. */
export const WRONG_SERVICE_MESSAGE =
  "This sign-in was made for a different service, so Stockroom can't accept it. Please disconnect Stockroom and connect it again.";

/**
 * Rewords a 401 from requireMcpAuth. Its technical text stays out of what the
 * user reads. A token made for another audience or issuer gets its own
 * sentence; everything else, expired, unreadable or missing, gets the
 * "reconnect" one. The status and the WWW-Authenticate challenge are kept, so
 * a client still knows where to sign in again.
 *
 * Better Auth reports a bad audience or issuer only as "invalid access token",
 * the same as a bad signature, so to pick the wording we read the claims of the
 * token it just refused, WITHOUT verifying them. That is safe because the
 * request is already refused: this only decides which sentence to show.
 */
function plainUnauthorized(response: Response, request: Request, expected: { issuer: string; audience: string }): Response {
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  const reason = /error_description="([^"]*)"/.exec(challenge)?.[1] ?? "";
  const forAnotherService = reason !== "token expired" && isForAnotherService(request, expected);
  const message = forAnotherService ? WRONG_SERVICE_MESSAGE : EXPIRED_MESSAGE;

  // One audit line for the refusal (SECURITY.md R14). Nobody is named: the token was not accepted, so nothing in
  // it can be trusted, and it is never written down.
  auditRefusal({ status: 401, reason: forAnotherService ? "wrong_service" : request.headers.has("Authorization") ? "expired" : "no_token" });

  const headers = new Headers(response.headers);
  // A request with no token has no error_description to replace, and shouldn't get one (RFC 6750).
  if (reason) headers.set("WWW-Authenticate", challenge.replace(/error_description="[^"]*"/, `error_description="${message}"`));
  headers.delete("Content-Length");
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status: 401,
    headers,
  });
}

/** True for a well-formed JWT whose issuer or audience isn't ours. Reads the claims without verifying them (see above). */
function isForAnotherService(request: Request, expected: { issuer: string; audience: string }): boolean {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  const payload = token?.split(".")[1];
  if (!payload) return false;
  try {
    const claims = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))) as { iss?: unknown; aud?: unknown };
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    return claims.iss !== expected.issuer || !audiences.includes(expected.audience);
  } catch {
    return false; // not a JWT at all: the "reconnect" sentence fits
  }
}

/** 403: the token is fine, but this user may not use this company's data. */
function forbidden(message: string): Response {
  return Response.json({ error: "forbidden", error_description: message }, { status: 403 });
}
