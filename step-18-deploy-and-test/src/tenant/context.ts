import { AsyncLocalStorage } from "node:async_hooks";
import type { AuthInfo } from "@modelcontextprotocol/server";
import * as z from "zod";
import { ENTERPRISE_BINDINGS } from "./databases";

/**
 * The tenant context: who is calling, for which company, with what rights.
 *
 * The /mcp guard builds it once per request (resolve.ts): orgId and userId
 * from the verified access token, role from the membership table read on this
 * request, tier from where the company's data lives, and a fresh requestId for
 * the logs. Every tool, resource and prompt reads it from here. Nothing takes
 * a company or user ID as an argument: anything the model sends is untrusted.
 *
 * Membership decides which company's data a call may touch (orgId); the role
 * decides what the call may do there.
 *
 * The schema is branded: the only way to get a TenantContext is to parse one
 * through this schema, which the guard does. So a tool can't put together
 * `{ orgId: "someone-else" }` by hand and pass it to forTenant; TypeScript
 * refuses it.
 */
export const TenantContextSchema = z
  .object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    role: z.enum(["admin", "member"]),
    // shared: shared tables with row-level security. enterprise: the company's
    // own Neon database. See TENANCY.md. Read from the tenants catalog on every
    // request. Only the tenant router uses tier and dbBinding; tools never do.
    tier: z.enum(["shared", "enterprise"]),
    // The Hyperdrive binding of an enterprise company's own database, from the
    // fixed list in databases.ts. Always null for the shared tier.
    dbBinding: z.enum(ENTERPRISE_BINDINGS).nullable(),
    requestId: z.uuid(),
  })
  .refine((t) => (t.tier === "shared") === (t.dbBinding === null), {
    message: "A shared company has no database binding, and an enterprise company must have one.",
  })
  .readonly()
  .brand<"TenantContext">();

export type TenantContext = z.infer<typeof TenantContextSchema>;
export type Role = TenantContext["role"];
export type Tier = TenantContext["tier"];

/** What a person is told when a call arrives with nobody signed in. Plain words: what happened and what to do. */
const NOT_SIGNED_IN = "No one is signed in on this connection, so nothing was done. Disconnect the app, connect it again and sign in.";

/** The part of a handler's context that carries the verified token. */
export type ContextWithAuth = { http?: { authInfo?: AuthInfo } };

/**
 * Returns the caller's tenant context. Throws if there is none, which only
 * happens if a handler is ever reached without passing the guard: failing
 * closed is safer than running a tool for nobody.
 */
export function requireTenant(ctx: ContextWithAuth): TenantContext {
  const parsed = TenantContextSchema.safeParse(ctx.http?.authInfo?.extra);
  if (!parsed.success) {
    throw new Error(NOT_SIGNED_IN);
  }
  return parsed.data;
}

/**
 * The same context, for the few SDK callbacks that receive no request
 * context (a resource template's autocomplete gets only the text typed so
 * far). The guard runs each /mcp request inside runAsTenant. Everything that
 * does receive a context should use requireTenant(ctx) instead.
 */
const tenantStorage = new AsyncLocalStorage<TenantContext>();

export function runAsTenant<T>(tenant: TenantContext, run: () => T): T {
  return tenantStorage.run(tenant, run);
}

/** Like requireTenant, for callbacks without a context. */
export function currentTenant(): TenantContext {
  const tenant = tenantStorage.getStore();
  if (!tenant) {
    throw new Error(NOT_SIGNED_IN);
  }
  return tenant;
}
