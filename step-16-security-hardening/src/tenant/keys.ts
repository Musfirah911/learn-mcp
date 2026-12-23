import * as z from "zod";
import type { TenantContext } from "./context";

/**
 * Names that carry the company, so two companies can never share an entry.
 *
 * Every KV key, Durable Object name, queue message, Workflow run, task and
 * event is built here from the verified tenant context, never from tool
 * input and never by hand (book lesson 18.12).
 */

const MAX_PART = 128;

/**
 * A KV key for the caller's company: org:<orgId>:<part>:<part>...
 *
 * Each part must be non-empty and free of ":", so a part can't be crafted to
 * step outside the company's prefix (a part of "x:org:other" would otherwise
 * produce a key that reads like another company's).
 */
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  if (parts.length === 0) {
    throw new Error("tenantKey needs at least one part after the company, such as tenantKey(ctx, \"settings\").");
  }
  for (const part of parts) {
    if (part.length === 0 || part.length > MAX_PART || part.includes(":")) {
      throw new Error(`A tenantKey part must be 1 to ${MAX_PART} characters with no ":".`);
    }
  }
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * The KV key of a company's placement (its tier and database binding), used
 * while the tenant context is still being built (resolve.ts), so it takes the
 * orgId from the verified token. Same shape and rule as tenantKey.
 */
export function placementKey(orgId: string): string {
  if (orgId.length === 0 || orgId.length > MAX_PART || orgId.includes(":")) throw new Error("That isn't a company ID.");
  return `org:${orgId}:placement`;
}

/**
 * A Durable Object name. "user" (the default) is per person in the company,
 * for drafts and personal rate limits; "company" is one object for the whole
 * company, for company-wide quotas.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  // Same rule as tenantKey: a part holding ":" could make one company's object name read like another's
  // (the company object "org:x" next to the user object "org:x:user:y"). IDs from a verified token or from D1 never do.
  for (const part of scope === "user" ? [ctx.orgId, ctx.userId] : [ctx.orgId]) {
    if (part.length === 0 || part.length > MAX_PART || part.includes(":")) {
      throw new Error(`A tenantObjectName part must be 1 to ${MAX_PART} characters with no ":".`);
    }
  }
  return scope === "user" ? `org:${ctx.orgId}:user:${ctx.userId}` : `org:${ctx.orgId}`;
}

/**
 * What every queue message, Workflow run, task and event carries, so the
 * code that handles it later knows which company and person it acts for.
 * The handler parses it with this schema and re-checks the person's current
 * membership and role before doing anything that matters: they may have been
 * removed since the work started.
 */
export const TenantEnvelopeSchema = z.strictObject({
  // The same bound as a key part (MAX_PART), so an ID that can't be a key can't be in an envelope.
  orgId: z.string().min(1).max(MAX_PART),
  userId: z.string().min(1).max(MAX_PART),
  requestId: z.uuid(),
});

export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

/** The envelope for work started by this request. */
export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
