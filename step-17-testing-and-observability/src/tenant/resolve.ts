import { ORG_CLAIM } from "../auth/auth";
import * as z from "zod";
import { type DbEnv, readTenantCatalog } from "../db/client";
import { type Role, type TenantContext, TenantContextSchema } from "./context";
import { ENTERPRISE_BINDINGS, type EnterpriseBinding, isEnterpriseBinding } from "./databases";
import { placementKey } from "./keys";
import { safeConsole } from "../observability";

/** Why a request gets no tenant context. The guard turns each into a 403. */
export type TenantRefusal = "no_company_claim" | "not_a_member" | "not_onboarded" | "misconfigured";

/** What resolveTenant needs: D1 for membership, the shared database for the catalog. */
export type ResolveEnv = { AUTH_DB: D1Database } & Pick<DbEnv, "HYPERDRIVE">;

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
 *   - tier and dbBinding say where the company's data lives, read from the
 *     tenants catalog on every request. A company with no catalog row is
 *     refused (fail closed, lesson 19.11), and so is one whose row names a
 *     binding that isn't on the fixed list,
 *   - requestId ties this request's log lines together.
 *
 * `placementCache` is for events/stream only (step 15), which reconnects every
 * few minutes and must not keep Neon awake: tier and dbBinding then come from a
 * copy in KV, at most an hour old. The role is never cached.
 */
export async function resolveTenant(
  env: ResolveEnv,
  claims: Record<string, unknown>,
  placementCache?: KVNamespace,
): Promise<TenantContext | { refused: TenantRefusal }> {
  const userId = claims.sub;
  const orgId = claims[ORG_CLAIM];
  if (typeof userId !== "string" || typeof orgId !== "string" || !userId || !orgId) {
    return { refused: "no_company_claim" };
  }

  const role = await currentRole(env.AUTH_DB, userId, orgId);
  if (!role) return { refused: "not_a_member" };

  const placement = placementCache ? await cachedPlacementOf(env, orgId, placementCache) : await placementOf(env, orgId);
  if ("refused" in placement) return placement;

  return TenantContextSchema.parse({
    orgId,
    userId,
    role,
    ...placement,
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

export type Placement = { tier: "shared"; dbBinding: null } | { tier: "enterprise"; dbBinding: EnterpriseBinding };

/**
 * Where a company's data lives, from its row in the tenants catalog.
 * Refuses rather than guesses: no row, an unknown tier, or a binding that
 * isn't on the fixed list all mean the company can't be served. Never falls
 * back to the shared tier.
 */
export async function placementOf(env: ResolveEnv, orgId: string): Promise<Placement | { refused: TenantRefusal }> {
  const row = await readTenantCatalog(env, orgId);
  if (!row) return { refused: "not_onboarded" };
  if (row.tier === "shared" && row.db_binding === null) return { tier: "shared", dbBinding: null };
  if (row.tier === "enterprise" && row.db_binding !== null && isEnterpriseBinding(row.db_binding)) {
    return { tier: "enterprise", dbBinding: row.db_binding };
  }
  // The company only, never the row: an operator must fix the catalog.
  safeConsole.error(JSON.stringify({ event: "tenant_catalog_invalid", orgId }));
  return { refused: "misconfigured" };
}

const PLACEMENT_TTL_SECONDS = 60 * 60;
const CachedPlacementSchema = z.union([
  z.object({ orgId: z.string(), tier: z.literal("shared"), dbBinding: z.null() }),
  z.object({ orgId: z.string(), tier: z.literal("enterprise"), dbBinding: z.enum(ENTERPRISE_BINDINGS) }),
]);

/**
 * placementOf, from KV when there is a copy. Only a good answer is kept, and a
 * copy is used only if it carries this company's own ID. KV being down means a
 * normal read, never a guess.
 */
async function cachedPlacementOf(env: ResolveEnv, orgId: string, cache: KVNamespace): Promise<Placement | { refused: TenantRefusal }> {
  const key = placementKey(orgId);
  const hit = CachedPlacementSchema.safeParse(await cache.get(key, "json").catch(() => null));
  if (hit.success && hit.data.orgId === orgId) {
    const { orgId: _orgId, ...placement } = hit.data;
    return placement;
  }
  const placement = await placementOf(env, orgId);
  if (!("refused" in placement)) {
    await cache.put(key, JSON.stringify({ orgId, ...placement }), { expirationTtl: PLACEMENT_TTL_SECONDS }).catch(() => {});
  }
  return placement;
}

/**
 * The user IDs of everyone in the company right now, for handing out an event.
 * Only for background work: orgId comes from a tenant envelope.
 */
export async function currentMembers(db: D1Database, orgId: string, limit: number): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT "userId" FROM "member" WHERE "organizationId" = ? ORDER BY "createdAt", "userId" LIMIT ?`)
    .bind(orgId, limit)
    .all<{ userId: string }>();
  return results.map((row) => row.userId);
}

/** The company a piece of background work is for, and what its starter may do now. */
export type WorkTenant = {
  /**
   * The context to pass to forTenant, so the work's writes go to the company's
   * own database under row-level security. Its `role` is NOT an authority:
   * for a user who has been removed it holds the lowest role, only because a
   * context must have one. Decide on `role` below, never on `company.role`.
   */
  company: TenantContext;
  /** The user's role in the company right now, or null if they are no longer a member. */
  role: Role | null;
};

/**
 * resolveTenant for background work (a queue message, later a Workflow run or
 * a task): the same checks, made from the tenant envelope the work carries
 * instead of a token.
 *
 * Background work can run long after the request that started it, so the
 * role captured back then proves nothing. This reads membership and role from
 * D1 now; the handler calls it right before each consequential action.
 *
 * Unlike resolveTenant, a user who is no longer a member is not refused here:
 * the handler still has to record, in the company's own data, that the work
 * was stopped and why. So it gets the company's context and `role: null`.
 * A company that is gone or misconfigured is still refused.
 */
export async function resolveForWork(
  env: ResolveEnv,
  envelope: { orgId: string; userId: string; requestId: string },
): Promise<WorkTenant | { refused: "not_onboarded" | "misconfigured" }> {
  const role = await currentRole(env.AUTH_DB, envelope.userId, envelope.orgId);

  const placement = await placementOf(env, envelope.orgId);
  if ("refused" in placement) return placement as { refused: "not_onboarded" | "misconfigured" };

  const company = TenantContextSchema.parse({
    orgId: envelope.orgId,
    userId: envelope.userId,
    role: role ?? "member",
    ...placement,
    // The request that started the work, so its log lines join up.
    requestId: envelope.requestId,
  });
  return { company, role };
}
