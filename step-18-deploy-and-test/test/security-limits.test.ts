import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENT_ERROR_CODES } from "../src/events/messages";
import { userState } from "../src/state/stub";
import { TenantContextSchema } from "../src/tenant/context";
import { HEAVY_READ_WEIGHT, rateLimitError, readRateLimitError } from "../src/tools/rate-limit";
import { callToolAs, orgIdOf, postRpcRaw } from "./helpers";
import { signInWithOAuth } from "./oauth";

// SECURITY.md R9, the per-user part: the rolling window behind the read limit, the read limit itself (apart from
// the write limit, with a heavier weight for tools that call Workers AI), and events/poll. The registration and
// sign-up caps are in test/security-caps.test.ts.

afterEach(() => void vi.restoreAllMocks());

const tenant = (orgId: string, userId: string) =>
  TenantContextSchema.parse({ orgId, userId, role: "member", tier: "shared", dbBinding: null, requestId: crypto.randomUUID() });

const MINUTE = 60_000;
const TOO_QUICKLY = /^You're asking for things too quickly\. Up to \d+ requests a minute are allowed, and this one went over that\. Nothing was changed\. Please wait \d+ seconds? and try again\.$/;

describe("the rolling window behind the read limit", () => {
  it("lets exactly 20 of 25 simultaneous calls through, and says how long to wait for the rest", async () => {
    const state = userState(tenant("org-win", "burst"));
    const results = await Promise.all(Array.from({ length: 25 }, () => state.checkWindow("burst", 20, MINUTE)));
    expect(results.filter((r) => r.ok)).toHaveLength(20);
    const refused = results.filter((r) => !r.ok);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(r.ok === false && r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.ok === false && r.retryAfterSeconds).toBeLessThanOrEqual(60);
    }
  });

  it("counts each bucket, each user and each company on its own", async () => {
    const a = userState(tenant("org-win", "separate"));
    expect(await a.checkWindow("one", 1, MINUTE)).toEqual({ ok: true });
    expect(await a.checkWindow("one", 1, MINUTE)).toMatchObject({ ok: false });
    expect(await a.checkWindow("two", 1, MINUTE)).toEqual({ ok: true });
    expect(await userState(tenant("org-win", "someone-else")).checkWindow("one", 1, MINUTE)).toEqual({ ok: true });
    expect(await userState(tenant("org-win-2", "separate")).checkWindow("one", 1, MINUTE)).toEqual({ ok: true });
  });

  it("is a rolling window: a call is allowed again exactly when the oldest one leaves it", async () => {
    const state = userState(tenant("org-win", "clock"));
    const t0 = Date.now();
    expect(await state.checkWindow("c", 2, 1000, 1, t0)).toEqual({ ok: true });
    expect(await state.checkWindow("c", 2, 1000, 1, t0 + 10)).toEqual({ ok: true });
    expect(await state.checkWindow("c", 2, 1000, 1, t0 + 20)).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(await state.checkWindow("c", 2, 1000, 1, t0 + 999)).toMatchObject({ ok: false });
    // The first call is a full window old; the second is still inside it.
    expect(await state.checkWindow("c", 2, 1000, 1, t0 + 1000)).toEqual({ ok: true });
    expect(await state.checkWindow("c", 2, 1000, 1, t0 + 1001)).toMatchObject({ ok: false });
  });

  it("counts a heavy call as several, and waits for enough weight to leave the window", async () => {
    const state = userState(tenant("org-win", "weights"));
    const t0 = Date.now();
    expect(await state.checkWindow("w", 4, 10_000, 1, t0)).toEqual({ ok: true });
    expect(await state.checkWindow("w", 4, 10_000, 3, t0 + 2000)).toEqual({ ok: true });
    // Full. A call of weight 2 needs two units free: the first leaves at t0 + 10 s, the other three at t0 + 12 s.
    expect(await state.checkWindow("w", 4, 10_000, 2, t0 + 3000)).toEqual({ ok: false, retryAfterSeconds: 9 });
  });

  it("never lets a call heavier than the whole limit lock a person out for good", async () => {
    const state = userState(tenant("org-win", "too-heavy"));
    expect(await state.checkWindow("h", 3, MINUTE, 4)).toEqual({ ok: true }); // counts as 3
    expect(await state.checkWindow("h", 3, MINUTE, 4)).toMatchObject({ ok: false });
  });
});

describe("the read limit", () => {
  it("answers in plain words once the limit is used up, and counts each person on their own", async () => {
    const small = { ...env, READ_RATE_LIMIT: "3" };
    const a = tenant("org-read", "limited-reader");
    for (let i = 0; i < 3; i++) expect(await readRateLimitError(small, a)).toBeUndefined();

    const refused = await readRateLimitError(small, a);
    expect(refused?.isError).toBe(true);
    expect(refused?.content[0]?.text).toMatch(TOO_QUICKLY);
    expect(refused?.content[0]?.text).toContain("Up to 3 requests a minute");

    expect(await readRateLimitError(small, tenant("org-read", "someone-else"))).toBeUndefined();
    expect(await readRateLimitError(small, tenant("org-read-2", "limited-reader"))).toBeUndefined();
  });

  it("is counted apart from the write limit, in both directions", async () => {
    const small = { ...env, READ_RATE_LIMIT: "1", WRITE_RATE_LIMIT: "1" };
    const t = tenant("org-read", "mixed");
    expect(await readRateLimitError(small, t)).toBeUndefined();
    expect(await readRateLimitError(small, t)).toBeDefined();
    // The reads used up their own limit, not the writes'.
    expect(await rateLimitError(small, t)).toBeUndefined();
    expect(await rateLimitError(small, t)).toBeDefined();
  });

  it("counts a heavy tool as more than one read", async () => {
    expect(HEAVY_READ_WEIGHT).toBeGreaterThan(1);
    const small = { ...env, READ_RATE_LIMIT: String(HEAVY_READ_WEIGHT * 2) };
    const t = tenant("org-read", "heavy");
    expect(await readRateLimitError(small, t, HEAVY_READ_WEIGHT)).toBeUndefined();
    expect(await readRateLimitError(small, t, HEAVY_READ_WEIGHT)).toBeUndefined();
    // The same call as a plain read would still have fitted three more times. It doesn't any more.
    expect(await readRateLimitError(small, t)).toBeDefined();
  });

  it("falls back to 120 a minute when the variable is missing or isn't a number", async () => {
    for (const value of [undefined, "", "many", "-5"]) {
      const t = tenant("org-read", `default-${value}`);
      // One call of weight 120 uses the whole default limit, so the next call of any weight is over it.
      expect(await readRateLimitError({ READ_RATE_LIMIT: value }, t, 120), String(value)).toBeUndefined();
      const refused = await readRateLimitError({ READ_RATE_LIMIT: value }, t);
      expect(refused?.content[0]?.text, String(value)).toContain("Up to 120 requests a minute");
    }
  });
});

describe("over /mcp and events/poll", () => {
  it("refuses a read in plain words, runs nothing, logs it as limited, and still lets that person write", async () => {
    const user = await signInWithOAuth("read-limited@example.com");
    const t = tenant(await orgIdOf(user.userId), user.userId);
    // The suite's limit is 1000 a minute: use all of it.
    expect(await userState(t).checkWindow("read", 1000, MINUTE, 1000)).toEqual({ ok: true });

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));

    const refused = await callToolAs(user.accessToken, "view_draft");
    expect(refused.isError).toBe(true);
    expect(refused.content[0]?.text).toMatch(TOO_QUICKLY);
    expect(refused.structuredContent).toBeUndefined();

    const line = JSON.parse(lines.find((l) => l.includes('"event":"tool_call"'))!) as Record<string, unknown>;
    expect(line).toMatchObject({ tool: "view_draft", outcome: "limited", actor: `user:${user.userId}` });

    const write = await callToolAs(user.accessToken, "add_to_draft", { product: "Hammer", quantity: 1 });
    expect(write.content[0]?.text ?? "").not.toMatch(/too quickly/);
  }, 120_000);

  it("counts a tool that calls Workers AI as several reads", async () => {
    const user = await signInWithOAuth("read-heavy@example.com");
    const t = tenant(await orgIdOf(user.userId), user.userId);
    // Two reads left: a plain read fits, a heavy one (HEAVY_READ_WEIGHT) doesn't, and it is refused before it embeds anything.
    expect(await userState(t).checkWindow("read", 1000, MINUTE, 998)).toEqual({ ok: true });

    expect((await callToolAs(user.accessToken, "view_draft")).isError).toBeFalsy();
    const heavy = await callToolAs(user.accessToken, "find_products", { query: "something for cutting metal", limit: 3 });
    expect(heavy.isError).toBe(true);
    expect(heavy.content[0]?.text).toMatch(TOO_QUICKLY);
  }, 120_000);

  it("refuses events/poll the same way, with the protocol's resource-exhausted code", async () => {
    const user = await signInWithOAuth("read-poller@example.com");
    const t = tenant(await orgIdOf(user.userId), user.userId);
    expect(await userState(t).checkWindow("read", 1000, MINUTE, 1000)).toEqual({ ok: true });

    const { body } = await postRpcRaw("events/poll", { name: "order.created", cursor: null }, undefined, user.accessToken);
    expect(body.error?.code).toBe(EVENT_ERROR_CODES.ResourceExhausted);
    expect(body.error?.message).toMatch(TOO_QUICKLY);
  }, 120_000);
});
