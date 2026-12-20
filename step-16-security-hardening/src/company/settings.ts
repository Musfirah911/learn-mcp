import * as z from "zod";
import { type DbEnv, forTenant } from "../db/client";
import { type CompanySettings, CompanySettingsSchema, type SettingsChanges, readSettings, updateSettings } from "../sales/settings";
import type { TenantContext } from "../tenant/context";
import { tenantKey } from "../tenant/keys";

/**
 * A company's settings: Neon is the source of truth (row-level security, the
 * company set per transaction), and Workers KV keeps a copy for a few minutes
 * so most reads skip the database.
 *
 * The cache key is always tenantKey(tenant, "settings"), which is
 * org:<orgId>:settings from the verified token, never a name built by hand.
 * The cached value also carries the orgId and is ignored unless it matches,
 * so even a key bug elsewhere couldn't hand one company another's settings.
 *
 * KV is eventually consistent: a delete reaches other Cloudflare locations
 * within about a minute. So after an update, a read in another location can
 * see the old settings for up to a minute, and never longer than CACHE_TTL.
 * TENANCY.md section 5 records this.
 */

export type SettingsEnv = DbEnv & { SETTINGS_CACHE: KVNamespace };

/** Seconds a cached copy lives. KV's minimum is 60. */
const CACHE_TTL = 300;

const CachedSchema = CompanySettingsSchema.extend({ orgId: z.string().min(1) });

export type SettingsRead = { settings: CompanySettings; cached: boolean } | null;

/** The caller's company settings, from the cache or Neon. Null if the company has no row. */
export async function getCompanySettings(env: SettingsEnv, tenant: TenantContext): Promise<SettingsRead> {
  const key = tenantKey(tenant, "settings");

  const hit = CachedSchema.safeParse(await env.SETTINGS_CACHE.get(key, "json").catch(() => null));
  if (hit.success && hit.data.orgId === tenant.orgId) {
    const { orgId: _orgId, ...settings } = hit.data;
    return { settings, cached: true };
  }

  const settings = await forTenant(env, tenant, (db) => readSettings(db, tenant.orgId));
  if (!settings) return null;
  // A failed cache write only costs a database read next time.
  await env.SETTINGS_CACHE.put(key, JSON.stringify({ ...settings, orgId: tenant.orgId }), {
    expirationTtl: CACHE_TTL,
  }).catch(() => {});
  return { settings, cached: false };
}

/**
 * Changes the caller's company settings in Neon, then clears the cached copy
 * so the next read loads the new values. The caller must have checked the
 * admin role. Null if the company has no row.
 */
export async function setCompanySettings(
  env: SettingsEnv,
  tenant: TenantContext,
  changes: SettingsChanges,
): Promise<CompanySettings | null> {
  const settings = await forTenant(env, tenant, (db) => updateSettings(db, tenant.orgId, tenant.userId, changes));
  // Cleared after the commit, never before: clearing first would let a read
  // in between cache the old values again.
  await env.SETTINGS_CACHE.delete(tenantKey(tenant, "settings"));
  return settings;
}
