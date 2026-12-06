import type { AuthInfo } from "@modelcontextprotocol/server";
import * as z from "zod";

/**
 * Who is calling, as every tool handler sees it.
 *
 * The /mcp guard (guard.ts) builds this once per request: userId and orgId
 * from the verified access token, role from the membership table in D1. Tools
 * read it with requireIdentity(ctx). No tool ever takes a user or company ID
 * as an argument, because anything the model sends is untrusted input.
 */
export const IdentitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(["admin", "member"]),
});

export type Identity = z.infer<typeof IdentitySchema>;
export type Role = Identity["role"];

/** The part of a tool handler's context that carries the verified token. */
type ContextWithAuth = { http?: { authInfo?: AuthInfo } };

/**
 * Returns the caller's identity. Throws if there is none, which only happens
 * if a tool is ever reached without passing the guard: failing closed is safer
 * than running a tool for nobody.
 */
export function requireIdentity(ctx: ContextWithAuth): Identity {
  const parsed = IdentitySchema.safeParse(ctx.http?.authInfo?.extra);
  if (!parsed.success) {
    throw new Error("This request has no signed-in user. Reconnect the app and sign in.");
  }
  return parsed.data;
}
