import { describe, expect, it } from "vitest";
import { userState } from "../src/state/stub";
import { TenantContextSchema } from "../src/tenant/context";
import { tenantObjectName } from "../src/tenant/keys";

const tenant = (orgId: string, userId: string) =>
  TenantContextSchema.parse({
    orgId,
    userId,
    role: "member",
    tier: "shared",
    dbBinding: null,
    requestId: crypto.randomUUID(),
  });

describe("UserState naming", () => {
  it("names the object from the company and the user", () => {
    expect(tenantObjectName(tenant("org-a", "u1"))).toBe("org:org-a:user:u1");
  });

  it("gives two companies with the same user ID two different objects", async () => {
    const a = userState(tenant("org-a", "same-user"));
    const b = userState(tenant("org-b", "same-user"));

    await a.addItem({ product: "Cordless Drill 18V", quantity: 2, customer: "Acme" });

    expect((await a.getDraft())?.items).toEqual([{ product: "Cordless Drill 18V", quantity: 2 }]);
    expect(await b.getDraft()).toBeNull();
  });

  it("gives the same user the same object on every call", async () => {
    await userState(tenant("org-c", "u1")).addItem({ product: "Hammer", quantity: 1 });
    const again = await userState(tenant("org-c", "u1")).getDraft();
    expect(again?.items).toEqual([{ product: "Hammer", quantity: 1 }]);
  });
});
