/**
 * The audit line for a refusal (SECURITY.md R14). A tool call that ran has its own line (`tool_call`, in
 * src/tenant/tool.ts); this is the line for a request that was turned away before any tool ran: no token, a
 * token for another service, a removed member, a connection without the scope, a cap that was reached.
 *
 * One refusal writes exactly one line. A line names who (a person, a service job, or "anonymous"), which
 * company and tool if they are known, the HTTP status and a fixed reason code, and never the token, an email
 * address, the arguments or any free text: logs are shared by every company and kept by the platform.
 */

/** Why a request was refused. A fixed list, so a line can't carry free text. */
export type RefusalReason =
  | "no_token"
  | "expired"
  | "wrong_service"
  | "no_company_claim"
  | "not_a_member"
  | "not_onboarded"
  | "misconfigured"
  | "missing_scope"
  | "registration_cap"
  | "signup_cap"
  | "too_large";

export type Refusal = {
  status: 401 | 403 | 413 | 429;
  reason: RefusalReason;
  /** `user:<id>`, or `service:<job>` for work with no person behind it. Left out for a caller we can't name. */
  actor?: string;
  orgId?: string;
  tool?: string;
};

/** The actor for a signed-in person. */
export const userActor = (userId: string): string => `user:${userId}`;

/** Writes the one audit line for a refusal. */
export function auditRefusal(refusal: Refusal): void {
  const { actor = "anonymous", orgId, tool, status, reason } = refusal;
  console.log(
    JSON.stringify({
      event: "auth_refused",
      at: new Date().toISOString(),
      actor,
      ...(orgId ? { orgId } : {}),
      ...(tool ? { tool } : {}),
      status,
      reason,
    }),
  );
}
