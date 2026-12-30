import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { userState } from "../src/state/stub";
import { TenantContextSchema } from "../src/tenant/context";
import { rateLimitError } from "../src/tools/rate-limit";
import { callToolAs, orgIdOf } from "./helpers";
import { signInWithOAuth } from "./oauth";

const tenant = (orgId: string, userId: string) =>
  TenantContextSchema.parse({ orgId, userId, role: "member", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });

describe("the write rate limit", () => {
  it("lets exactly 20 of 25 simultaneous calls through", async () => {
    const state = userState(tenant("org-rl", "burst"));
    const results = await Promise.all(Array.from({ length: 25 }, () => state.checkRate(20)));
    expect(results.filter((r) => r.ok)).toHaveLength(20);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(5);
    for (const r of refused) expect(r.ok === false && r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    for (const r of refused) expect(r.ok === false && r.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("returns an error the model can act on, and counts each user on their own", async () => {
    const small = { ...env, WRITE_RATE_LIMIT: "3" };
    const a = tenant("org-rl", "limited-user");
    for (let i = 0; i < 3; i++) expect(await rateLimitError(small, a)).toBeUndefined();

    const refused = await rateLimitError(small, a);
    expect(refused?.isError).toBe(true);
    expect(refused?.content[0]?.text).toMatch(
      /^You're making changes too quickly\. Up to 3 changes a minute are allowed.*Nothing was changed\. Please wait \d+ seconds? and try again\.$/,
    );

    // Another user, and the same user ID in another company, are not affected.
    expect(await rateLimitError(small, tenant("org-rl", "someone-else"))).toBeUndefined();
    expect(await rateLimitError(small, tenant("org-rl-2", "limited-user"))).toBeUndefined();
  });

  it("stops every write tool over /mcp but not the read-only ones", async () => {
    const user = await signInWithOAuth("rate-limited@example.com");
    const state = userState(tenant(await orgIdOf(user.userId), user.userId));
    // The suite's limit is 1000 a minute: use them all up.
    await Promise.all(Array.from({ length: 1000 }, () => state.checkRate(1000)));

    const writes: [string, Record<string, unknown>][] = [
      ["add_to_draft", { product: "Hammer", quantity: 1 }],
      ["clear_draft", {}],
      ["submit_draft", {}],
      ["create_order", { customer: "a@b.example", items: [{ product: "Hammer", quantity: 1 }] }],
      ["update_company_settings", { currency: "USD" }],
      ["update_company_playbook", { monthly_revenue_target: 1000 }],
      ["invite_member", { email: "new@example.com" }],
      ["remove_member", { email: "new@example.com" }],
      ["add_policy_document", { document: "p", text: "1. x" }],
    ];
    for (const [name, args] of writes) {
      const result = await callToolAs(user.accessToken, name, args).catch((e: unknown) => e);
      // A wrong-shaped argument would be a protocol error before the tool runs, so check the tool's own reply.
      expect(result, name).not.toBeInstanceOf(Error);
      expect((result as { content: { text: string }[] }).content[0]!.text, name).toMatch(/^You're making changes too quickly/);
    }

    const read = await callToolAs(user.accessToken, "view_draft");
    expect(read.isError).toBeFalsy();
  }, 120_000);
});
