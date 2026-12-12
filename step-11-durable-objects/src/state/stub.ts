import { exports } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { UserState } from "./user-state";

// A Durable Object class the Worker exports (declared in cloudflare.config.ts)
// is a namespace at runtime, but the generated types only know it as a generic
// class, so this one cast gives it its real type.
const userStates = (exports as unknown as { UserState: DurableObjectNamespace<UserState> }).UserState;

/**
 * The caller's own UserState object. This is the only place a UserState is
 * named, and the name comes from the verified company and user in the tenant
 * context, never from tool input, so one user can't reach another's draft.
 */
export function userState(tenant: TenantContext) {
  return userStates.getByName(tenantObjectName(tenant, "user"));
}
