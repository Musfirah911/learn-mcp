/**
 * The Hyperdrive bindings an enterprise company's data may live behind.
 *
 * A fixed list, written here and in cloudflare.config.ts, never a name read from
 * data as-is: the tenants catalog names a binding, and the router uses it only
 * if it is on this list. So a bad catalog row (or one someone tampered with)
 * can't point a company at an arbitrary binding of this Worker.
 *
 * Adding an enterprise company with its own database means: create its Neon
 * database and Hyperdrive config, add a binding to cloudflare.config.ts, add its
 * name here, deploy, then point its catalog row at it (TENANCY.md section 2).
 *
 * This file has no imports, so the Node scripts (npm run neon:migrate:all,
 * tenants:set) can read the same list the Worker uses.
 */
export const ENTERPRISE_BINDINGS = ["HYPERDRIVE_ENTERPRISE_1"] as const;

export type EnterpriseBinding = (typeof ENTERPRISE_BINDINGS)[number];

export function isEnterpriseBinding(name: string): name is EnterpriseBinding {
  return (ENTERPRISE_BINDINGS as readonly string[]).includes(name);
}
