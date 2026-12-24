import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { type TenantEnvelope, tenantObjectName } from "../tenant/keys";
import type { UserState } from "./user-state";

// The binding is declared by worker name in cloudflare.config.ts, so the
// generated types know it only as an untyped namespace. This gives it the
// class's real method types (a type annotation only: nothing changes at runtime).
const userStates = env.USER_STATE as DurableObjectNamespace<UserState>;

/**
 * The caller's own UserState object. This file is the only place a UserState is
 * named, and the name comes from the verified company and user in the tenant
 * context, never from tool input, so one user can't reach another's draft.
 */
export function userState(tenant: TenantContext) {
  return userStates.getByName(tenantObjectName(tenant, "user"));
}

/**
 * The object for limits that belong to no person (the registration and sign-up caps, src/auth/abuse.ts). It is
 * the same class under a fixed name, so it needs no new binding or migration. The name can't collide with a
 * person's object: those all start with "org:" (tenantObjectName), and this one never does.
 */
export function serverLimits() {
  return userStates.getByName("server:limits");
}

/**
 * The same object, for background work. The pair comes from a tenant envelope,
 * or from a company's own member list in D1, never from tool input.
 */
export function userStateFor(owner: Pick<TenantEnvelope, "orgId" | "userId">) {
  return userStates.getByName(tenantObjectName(owner, "user"));
}
