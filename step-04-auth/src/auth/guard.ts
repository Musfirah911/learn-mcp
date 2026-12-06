import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { type AuthEnv, ORG_CLAIM, createAuth, mcpResource } from "./auth";
import { type Identity, type Role, runAsIdentity } from "./identity";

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
 * After that, we decide what the token means for this request:
 *   - userId is the token's subject (`sub`),
 *   - orgId is the company the user chose when connecting (the `org_id` claim),
 *   - role is read from the membership table now, on every request, so a user
 *     removed from the company or demoted loses access on their next call,
 *     even though their token is still valid.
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
      const userId = claims.sub;
      const orgId = claims[ORG_CLAIM];
      if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) {
        return forbidden("This token doesn't name a user and a company. Disconnect the app and connect it again.");
      }

      const role = await currentRole(env.AUTH_DB, userId, orgId);
      if (!role) {
        return forbidden("You are not a member of this company any more. Ask an admin to add you, then reconnect.");
      }

      const identity: Identity = { userId, orgId, role };
      const authInfo: AuthInfo = {
        token: bearerToken(req),
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
        ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
        resource: new URL(resource),
        extra: identity,
      };
      // Also keep the identity for this request's context-free callbacks.
      return runAsIdentity(identity, () => serve(req, authInfo));
    },
    { resource },
  );

  return protectedHandler(request);
}

/**
 * The user's role in the company right now, or null if they aren't a member.
 * Better Auth stores roles as a comma-separated list. "owner" is Better Auth's
 * built-in top role; we treat it as admin, since this server has only two roles.
 */
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;

  const roles = row.role.split(",").map((r) => r.trim());
  if (roles.includes("admin") || roles.includes("owner")) return "admin";
  if (roles.includes("member")) return "member";
  return null; // an unknown role gets no access rather than a guess
}

function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  return header.replace(/^(Bearer|DPoP)\s+/i, "");
}

/** 403: the token is fine, but this user may not use this company's data. */
function forbidden(message: string): Response {
  return Response.json({ error: "forbidden", error_description: message }, { status: 403 });
}
