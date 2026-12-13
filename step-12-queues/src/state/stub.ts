import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { UserState } from "./user-state";

// The binding is declared by worker name in cloudflare.config.ts, so the
// generated types know it only as an untyped namespace. This gives it the
// class's real method types (a type annotation only: nothing changes at runtime).
const userStates = env.USER_STATE as DurableObjectNamespace<UserState>;

/**
 * The caller's own UserState object. This is the only place a UserState is
 * named, and the name comes from the verified company and user in the tenant
 * context, never from tool input, so one user can't reach another's draft.
 */
export function userState(tenant: TenantContext) {
  return userStates.getByName(tenantObjectName(tenant, "user"));
}
