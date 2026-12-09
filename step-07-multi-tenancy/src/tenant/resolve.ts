import { ORG_CLAIM } from "../auth/auth";
import { type Role, type TenantContext, TenantContextSchema, type Tier } from "./context";

/** Why a request gets no tenant context. The guard turns each into a 403. */
export type TenantRefusal = "no_company_claim" | "not_a_member";

/**
 * Turns a verified token's claims into this request's tenant context.
 *
 * The token has already been checked (signature, issuer, audience, expiry) by
 * the guard. Here:
 *   - userId is the token's subject (`sub`),
 *   - orgId is the company the user picked when connecting (the org_id claim).
 *     A token speaks for that one company for its whole life; to work in
 *     another, the user reconnects,
 *   - role is read from the membership table now, on every request, so a user
 *     removed from the company or demoted loses access on their next call,
 *     even though their token is still valid,
 *   - tier says where the company's data lives,
 *   - requestId ties this request's log lines together.
 */
export async function resolveTenant(
  db: D1Database,
  claims: Record<string, unknown>,
): Promise<TenantContext | { refused: TenantRefusal }> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) {
    return { refused: "no_company_claim" };
  }

  const role = await currentRole(db, userId, orgId);
  if (!role) return { refused: "not_a_member" };

  return TenantContextSchema.parse({
    orgId,
    userId,
    role,
    tier: tierOf(orgId),
    requestId: crypto.randomUUID(),
  });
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

/**
 * Where a company's data lives. Every company is in the shared tier for now:
 * the tenants catalog and the router to a dedicated database come next
 * (TENANCY.md section 2), and only this function changes then.
 */
function tierOf(_orgId: string): Tier {
  return "shared";
}
