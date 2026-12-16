import type { AuthContext } from "better-auth";
import { getOrgAdapter } from "better-auth/plugins";
import { type AuthEnv, ORGANIZATION_OPTIONS, createAuth } from "../auth/auth";
import type { Role, TenantContext } from "../tenant/context";

/**
 * Company membership in D1, for the member tools.
 *
 * Better Auth's organization endpoints (/organization/invite-member and so
 * on) expect a signed-in browser session, and the connector holds an OAuth
 * access token instead. So these functions write through the organization
 * plugin's own database adapter (getOrgAdapter, with the plugin's options),
 * the same code the endpoints use, inside the tenant context:
 *   - the company is always tenant.orgId, from the verified token. Nothing
 *     here takes an organization ID, so a tool can't name another company;
 *   - the caller's admin role is checked by each tool, from tenant.role, which
 *     the guard read from D1 on this request. The adapter checks nothing, so
 *     the tool's check is the only one. That is why every function that
 *     changes membership takes the TenantContext and asserts it is an admin.
 */

export type MembersEnv = AuthEnv & { AUTH_DB: D1Database };

/** Better Auth stores roles as a comma-separated list; owner counts as admin here. */
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

/** Fails closed if a tool forgot its own admin check. */
function assertAdmin(tenant: TenantContext): void {
  if (tenant.role !== "admin") throw new Error("Only an admin may change the company's members.");
}

async function orgAdapter(env: MembersEnv) {
  const context = await createAuth(env).$context;
  // $context is typed with our exact options, which TypeScript won't widen to
  // the general AuthContext getOrgAdapter asks for (a variance limit in the
  // types, not a different object): it is the same context the plugin's own
  // endpoints pass in.
  return { context, org: getOrgAdapter(context as unknown as AuthContext, ORGANIZATION_OPTIONS) };
}

// ---------------------------------------------------------------- companies

/** At most this many companies are listed; nobody is in more in practice. */
export const MAX_COMPANIES = 50;

export type MyCompany = { name: string; role: Role; current: boolean };

/**
 * The caller's own memberships, by the token's user ID, never anyone else's.
 * Marks the company this connection speaks for. Company IDs are left out on
 * purpose: no tool takes one, so the model has no use for them.
 */
export async function listMyCompanies(
  db: D1Database,
  tenant: TenantContext,
): Promise<{ companies: MyCompany[]; truncated: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, m."role" AS role
         FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
        WHERE m."userId" = ?
        ORDER BY o."name"
        LIMIT ?`,
    )
    .bind(tenant.userId, MAX_COMPANIES + 1)
    .all<{ id: string; name: string; role: string }>();
  const companies = results.slice(0, MAX_COMPANIES).map((row) => ({
    name: row.name,
    role: toRole(row.role),
    current: row.id === tenant.orgId,
  }));
  return { companies, truncated: results.length > MAX_COMPANIES };
}

// ---------------------------------------------------------------- invite

/** Pending invitations a company may have at once (Better Auth's default limit). */
export const MAX_PENDING_INVITATIONS = 100;

export type InviteOutcome =
  | {
      ok: true;
      /** created: a new invitation. existing: the same one was already pending. replaced: a pending one with another role was cancelled. */
      status: "created" | "existing" | "replaced";
      invitationId: string;
      email: string;
      role: Role;
      expiresAt: string;
    }
  | { ok: false; reason: "already_member" | "too_many_pending" };

/**
 * Invites an email address to the caller's company with a role. Sends
 * nothing: the tool returns a link for the admin to pass on themselves. The
 * invitee accepts on /accept-invitation, signed in with that email, verified.
 */
export async function inviteMember(
  env: MembersEnv,
  tenant: TenantContext,
  email: string,
  role: Role,
): Promise<InviteOutcome> {
  assertAdmin(tenant);
  const organizationId = tenant.orgId;
  const { context, org } = await orgAdapter(env);

  if (await org.findMemberByEmail({ email, organizationId })) return { ok: false, reason: "already_member" };

  const now = new Date();
  const pending = (await org.findPendingInvitation({ email, organizationId })).filter(
    (invitation) => new Date(invitation.expiresAt) > now,
  );

  // The same invitation again changes nothing, so a retry is safe.
  const same = pending.find((invitation) => toRole(invitation.role) === role);
  if (same) {
    return { ok: true, status: "existing", invitationId: same.id, email, role, expiresAt: new Date(same.expiresAt).toISOString() };
  }

  // A pending invitation with another role is cancelled, so only one is live.
  for (const invitation of pending) {
    await org.updateInvitation({ invitationId: invitation.id, status: "canceled", fromStatus: "pending" });
  }

  if ((await org.findPendingInvitations({ organizationId })).length >= MAX_PENDING_INVITATIONS) {
    return { ok: false, reason: "too_many_pending" };
  }

  const inviter = await context.internalAdapter.findUserById(tenant.userId);
  if (!inviter) throw new Error("The inviting user no longer exists.");

  const invitation = await org.createInvitation({
    invitation: { email, role, organizationId, teamIds: [] },
    user: inviter,
  });
  return {
    ok: true,
    status: pending.length > 0 ? "replaced" : "created",
    invitationId: invitation.id,
    email,
    role,
    expiresAt: new Date(invitation.expiresAt).toISOString(),
  };
}

// ---------------------------------------------------------------- remove

export type RemoveOutcome =
  /** userId is for our own clean-up (step 15). The tool doesn't show it. */
  | { ok: true; userId: string; name: string; email: string; role: Role; cancelledInvitations: number }
  | { ok: false; reason: "not_found" | "self" | "owner" };

/**
 * Removes a member from the caller's company. Their tokens stay valid, but
 * the guard reads membership from D1 on every request, so their next call is
 * refused with a 403. Their pending invitations to this company are
 * cancelled too, so they can't simply accept their way back in.
 *
 * "not_found" is the answer both for an email nobody uses and for someone who
 * is in another company: the lookup is only ever inside tenant.orgId.
 */
export async function removeMember(env: MembersEnv, tenant: TenantContext, email: string): Promise<RemoveOutcome> {
  assertAdmin(tenant);
  const organizationId = tenant.orgId;
  const { org } = await orgAdapter(env);

  const member = await org.findMemberByEmail({ email, organizationId });
  if (!member) return { ok: false, reason: "not_found" };
  // An admin can't remove themselves, which also means a company never loses
  // its last admin through this tool: another admin has to do it.
  if (member.userId === tenant.userId) return { ok: false, reason: "self" };
  if (String(member.role).split(",").map((r) => r.trim()).includes("owner")) return { ok: false, reason: "owner" };

  await org.deleteMember({ memberId: member.id, organizationId, userId: member.userId });

  const pending = await org.findPendingInvitation({ email, organizationId });
  for (const invitation of pending) {
    await org.updateInvitation({ invitationId: invitation.id, status: "canceled", fromStatus: "pending" });
  }

  return {
    ok: true,
    userId: member.userId,
    name: member.user.name,
    email: member.user.email,
    role: toRole(String(member.role)),
    cancelledInvitations: pending.length,
  };
}
