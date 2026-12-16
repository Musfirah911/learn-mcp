import * as z from "zod";
import { forTenant } from "../db/client";
import { type CompanyPlaybook, CompanyPlaybookSchema, type PlaybookChanges, readPlaybook, upsertPlaybook } from "../sales/playbook";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/keys";
import type { SettingsEnv } from "./settings";

/**
 * A company's playbook: Neon is the source of truth, Workers KV keeps a copy
 * for a minute. Same pattern as settings.ts: the key is tenantKey(tenant,
 * "playbook") and the cached value carries its orgId, ignored unless it
 * matches the caller's company. KV's minimum TTL is 60, which is also the
 * skills cache hint, so a stale copy never outlives what clients already keep.
 */

const CACHE_TTL = 60;
const CachedSchema = CompanyPlaybookSchema.extend({ orgId: z.string().min(1) });

/** The caller's company playbook, from the cache or Neon. Null if it has none. */
export async function getCompanyPlaybook(env: SettingsEnv, tenant: TenantContext): Promise<CompanyPlaybook | null> {
  const key = tenantKey(tenant, "playbook");
  const hit = CachedSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json").catch(() => null));
  if (hit.success && hit.data.orgId === tenant.orgId) {
    const { orgId: _orgId, ...playbook } = hit.data;
    return playbook;
  }
  const playbook = await forTenant(env, tenant, (db) => readPlaybook(db, tenant.orgId));
  if (!playbook) return null;
  await env.SETTINGS_CACHE.put(key, JSON.stringify({ ...playbook, orgId: tenant.orgId }), { expirationTtl: CACHE_TTL }).catch(() => {});
  return playbook;
}

/** Saves the changes, then clears the cached copy (after the commit, never before). The caller must have checked the admin role. */
export async function setCompanyPlaybook(env: SettingsEnv, tenant: TenantContext, changes: PlaybookChanges): Promise<CompanyPlaybook> {
  const playbook = await forTenant(env, tenant, (db) => upsertPlaybook(db, tenant.orgId, tenant.userId, changes));
  await env.SETTINGS_CACHE.delete(tenantKey(tenant, "playbook"));
  return playbook;
}
