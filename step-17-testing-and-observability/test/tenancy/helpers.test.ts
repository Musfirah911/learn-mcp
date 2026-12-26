import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { type TenantContext, TenantContextSchema, currentTenant, runAsTenant } from "../../src/tenant/context";
import { TenantEnvelopeSchema, tenantEnvelope, tenantKey, tenantObjectName } from "../../src/tenant/keys";
import { registerTenantTool } from "../../src/tenant/tool";

// The tenant helpers on their own, no network: every name they build starts
// with the company, and nothing a caller passes can step outside it.

/** A tenant context the way the guard makes one: parsed through the schema. */
function tenant(orgId: string, userId: string): TenantContext {
  return TenantContextSchema.parse({ orgId, userId, role: "member", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });
}

const a = tenant("org-a", "user-1");
const b = tenant("org-b", "user-1");

describe("tenantKey", () => {
  it("puts the company first", () => {
    expect(tenantKey(a, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(a, "cache", "orders", "2025")).toBe("org:org-a:cache:orders:2025");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("refuses no parts, an empty part, a part with ':' and an over-long part", () => {
    expect(() => tenantKey(a)).toThrow(/at least one part/);
    expect(() => tenantKey(a, "")).toThrow(/no ":"/);
    // Without this check, this part would make a key that reads like org-b's.
    expect(() => tenantKey(a, "x:org:org-b:settings")).toThrow(/no ":"/);
    expect(() => tenantKey(a, "x".repeat(129))).toThrow(/no ":"/);
  });
});

describe("tenantObjectName", () => {
  it("names a per-user object and a company-wide object", () => {
    expect(tenantObjectName(a)).toBe("org:org-a:user:user-1");
    expect(tenantObjectName(a, "company")).toBe("org:org-a");
  });

  it("gives the same user in two companies two different objects", () => {
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request, and parses back unchanged", () => {
    const envelope = tenantEnvelope(a);
    expect(envelope).toEqual({ orgId: "org-a", userId: "user-1", requestId: a.requestId });
    expect(TenantEnvelopeSchema.parse(JSON.parse(JSON.stringify(envelope)))).toEqual(envelope);
  });

  it("refuses a missing field, an extra field and a request ID that isn't one", () => {
    const envelope = tenantEnvelope(a);
    expect(TenantEnvelopeSchema.safeParse({ orgId: "org-a", userId: "user-1" }).success).toBe(false);
    expect(TenantEnvelopeSchema.safeParse({ ...envelope, role: "admin" }).success).toBe(false);
    expect(TenantEnvelopeSchema.safeParse({ ...envelope, requestId: "1" }).success).toBe(false);
  });
});

describe("the tenant context", () => {
  it("can't be made by hand: only the schema makes one", () => {
    const handMade = { orgId: "org-b", userId: "user-1", role: "admin", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() } as const;
    // @ts-expect-error A plain object is not a TenantContext; it has no brand.
    expect(tenantKey(handMade, "settings")).toBe("org:org-b:settings");
  });

  it("refuses a role or tier it doesn't know", () => {
    const base = { orgId: "o", userId: "u", requestId: crypto.randomUUID() };
    expect(TenantContextSchema.safeParse({ ...base, role: "owner", tier: "shared" }).success).toBe(false);
    expect(TenantContextSchema.safeParse({ ...base, role: "admin", tier: "gold" }).success).toBe(false);
  });

  it("is available to context-free callbacks inside runAsTenant, and nowhere else", () => {
    expect(runAsTenant(a, () => currentTenant())).toBe(a);
    expect(() => currentTenant()).toThrow(/No one is signed in/);
  });
});

describe("registerTenantTool", () => {
  const config = { title: "t", description: "d", outputSchema: z.object({}), annotations: {}, access: "read" as const };
  const handler = async () => ({ content: [] });

  it("accepts a strict input schema", () => {
    const server = new McpServer({ name: "test", version: "0" });
    expect(() => registerTenantTool(server, "ok", { ...config, inputSchema: z.strictObject({}) }, handler)).not.toThrow();
  });

  it("refuses a plain z.object, which would silently drop an org_id argument", () => {
    const server = new McpServer({ name: "test", version: "0" });
    expect(() => registerTenantTool(server, "loose", { ...config, inputSchema: z.object({}) }, handler)).toThrow(
      /must be z.strictObject/,
    );
    expect(() => registerTenantTool(server, "passthrough", { ...config, inputSchema: z.looseObject({}) }, handler)).toThrow(
      /must be z.strictObject/,
    );
  });
});
