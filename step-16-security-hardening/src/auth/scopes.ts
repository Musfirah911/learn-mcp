/**
 * The scopes a connection can hold, and what each one allows.
 *
 * A scope is what the USER let this AI app do on their behalf, written into the
 * access token when they approve the connection. It is not what the user is
 * allowed to do: that is their role in the company, read from the database on
 * every request. A call needs both. (MCP security best practices, "Scope
 * Minimization": a token should open only what the app needs.)
 *
 * This file holds only names and plain text, so Better Auth's schema CLI can
 * load src/auth/auth.ts in Node without pulling in the MCP SDK.
 */

/**
 * How a tool is gated. The rule is the same for every tool:
 *   read   a tool that only reads (readOnlyHint: true), except the admin lists
 *   write  a tool that changes data, and any member may use it
 *   admin  a tool only a company admin may use (it checks tenant.role too)
 */
export type ToolAccess = "read" | "write" | "admin";

export const ACCESS_SCOPE: Record<ToolAccess, string> = {
  read: "sales:read",
  write: "sales:write",
  admin: "company:admin",
};

/** Every scope for /mcp, advertised to clients so they ask for them when they connect. */
export const RESOURCE_SCOPES: readonly string[] = Object.values(ACCESS_SCOPE);

/** What a scope lets an app do, in words for the person approving it (the consent page). */
export const SCOPE_DESCRIPTIONS: Record<string, string> = {
  openid: "know who you are",
  profile: "see your name",
  email: "see your email address",
  offline_access: "stay connected without asking you to sign in again",
  [ACCESS_SCOPE.read]: "read your company's sales data",
  [ACCESS_SCOPE.write]: "create and change orders, imports and reports",
  [ACCESS_SCOPE.admin]: "manage your company's members and settings",
};

/** The same, as the end of a sentence about the missing permission. */
const AREA: Record<ToolAccess, string> = {
  read: "reading your sales data",
  write: "creating and changing orders, imports and reports",
  admin: "managing your company's members and settings",
};

/**
 * The 403 message for a connection that lacks the scope (SECURITY.md section 7).
 * It goes into the WWW-Authenticate error_description, so it must stay inside
 * RFC 6750's character set: printable ASCII with no double quote or backslash.
 */
export function insufficientScopeMessage(access: ToolAccess): string {
  return `Your connection wasn't given permission to do this. Reconnect Stockroom and allow access to ${AREA[access]} when it asks.`;
}
