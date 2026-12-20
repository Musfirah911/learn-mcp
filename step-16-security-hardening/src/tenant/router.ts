import type { TenantContext } from "./context";
import type { EnterpriseBinding } from "./databases";

/**
 * The tenant router: turns a tenant context into the database to connect to.
 *
 *   shared tier      → HYPERDRIVE, the shared Neon database, where row-level
 *                      security keeps companies apart.
 *   enterprise tier  → the company's own Hyperdrive binding, pointing at its
 *                      own Neon database (still under the same RLS policies).
 *
 * Only forTenant (src/db/client.ts) calls this. Tools never see a connection
 * string, a binding or the tier: they call forTenant with the tenant context
 * and get a client for the right database. A test checks that no file in
 * src/tools/ or src/sales/ mentions the tier, a binding or this router.
 */

type Binding = { connectionString: string };

/** The Worker's database bindings. Enterprise ones may be missing until deployed. */
export type RouterEnv = { HYPERDRIVE: Binding } & Partial<Record<EnterpriseBinding, Binding>>;

export function connectionStringFor(env: RouterEnv, tenant: TenantContext): string {
  if (tenant.tier === "shared") return env.HYPERDRIVE.connectionString;

  // The context schema already insists an enterprise company has a known
  // binding; checked again here so a bug elsewhere fails closed, never falls
  // back to the shared database.
  const name = tenant.dbBinding;
  const binding = name ? env[name] : undefined;
  if (!name || !binding) {
    throw new Error(
      `This company's database (${name ?? "none"}) isn't connected to the server. An operator must add its Hyperdrive binding and redeploy.`,
    );
  }
  return binding.connectionString;
}
