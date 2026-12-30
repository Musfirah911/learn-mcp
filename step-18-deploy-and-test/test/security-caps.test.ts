import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REGISTER_PATH, SIGNUP_PATH, abuseLimit, addressKey } from "../src/auth/abuse";
import { serverLimits } from "../src/state/stub";

// SECURITY.md R9, the caps on the public doors: one global cap on registering an OAuth client, and a per-address
// cap on signing up. This file never signs anyone in, so the counters start empty and the tests run in the order
// written: the last one fills the real counter and must stay last.

afterEach(() => void vi.restoreAllMocks());

const HOUR = 3_600_000;
const ORIGIN = "http://localhost";
const post = (path: string, headers: Record<string, string> = {}) => new Request(`${ORIGIN}${path}`, { method: "POST", headers });
const REGISTRATION_REFUSAL =
  /^Too many apps have tried to connect to Stockroom in the last hour, so no more can be added right now\. Nothing was set up\. Please try again in about \d+ minutes?\.$/;
const SIGNUP_REFUSAL =
  /^Too many accounts were created from your network in the last hour, so another can't be made right now\. Nothing was created\. Please try again in about \d+ minutes?\.$/;

type Refusal = { error: string; error_description: string; message: string };

describe("the registration cap (one for the whole server)", () => {
  it("answers 429 in plain words after the cap, with Retry-After, and a cap reached over an hour ago doesn't count", async () => {
    // A full counter from two hours ago: its rows have already left the window.
    expect(await serverLimits().checkWindow("register", 3, HOUR, 3, Date.now() - 2 * HOUR)).toEqual({ ok: true });

    const cap = { REGISTRATION_CAP_PER_HOUR: "3" };
    for (let i = 0; i < 3; i++) expect(await abuseLimit(post(REGISTER_PATH), cap), `call ${i + 1}`).toBeUndefined();

    const refused = await abuseLimit(post(REGISTER_PATH), cap);
    expect(refused?.status).toBe(429);
    const wait = Number(refused?.headers.get("Retry-After"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(3600);
    const body = (await refused!.json()) as Refusal;
    expect(body.error).toBe("too_many_requests");
    expect(body.error_description).toMatch(REGISTRATION_REFUSAL);
    expect(body.message).toBe(body.error_description);
  });

  it("touches nothing else while it is full: other paths, other methods, and every step of a CIMD sign-in", async () => {
    const cap = { REGISTRATION_CAP_PER_HOUR: "3" };
    const others: [string, string][] = [
      ["GET", REGISTER_PATH],
      ["POST", "/api/auth/oauth2/authorize"],
      ["POST", "/api/auth/oauth2/token"],
      ["POST", "/api/auth/oauth2/consent"],
      ["POST", "/api/auth/sign-in/email"],
      ["GET", "/.well-known/oauth-authorization-server"],
      ["POST", "/mcp"],
    ];
    for (const [method, path] of others) {
      expect(await abuseLimit(new Request(`${ORIGIN}${path}`, { method }), cap), `${method} ${path}`).toBeUndefined();
    }
  });
});

describe("the sign-up cap (per address)", () => {
  const from = (address: string) => post(SIGNUP_PATH, { "CF-Connecting-IP": address });

  it("answers 429 in plain words after the cap, for that address only", async () => {
    const cap = { SIGNUP_CAP_PER_HOUR: "2" };
    expect(await abuseLimit(from("203.0.113.7"), cap)).toBeUndefined();
    expect(await abuseLimit(from("203.0.113.7"), cap)).toBeUndefined();

    const refused = await abuseLimit(from("203.0.113.7"), cap);
    expect(refused?.status).toBe(429);
    expect(Number(refused?.headers.get("Retry-After"))).toBeGreaterThan(0);
    const body = (await refused!.json()) as Refusal;
    expect(body.error_description).toMatch(SIGNUP_REFUSAL);
    expect(body.message).toBe(body.error_description);

    // Another address is a different person.
    expect(await abuseLimit(from("203.0.113.8"), cap)).toBeUndefined();
  });

  it("counts an IPv6 address by its /64, so a network can't get around the cap by changing the end of its address", async () => {
    const cap = { SIGNUP_CAP_PER_HOUR: "1" };
    expect(await abuseLimit(from("2001:db8:1:2::1"), cap)).toBeUndefined();
    expect((await abuseLimit(from("2001:db8:1:2:ffff:0:0:9"), cap))?.status).toBe(429);
    expect(await abuseLimit(from("2001:db8:1:3::1"), cap)).toBeUndefined();
  });

  it("has no address to count without Cloudflare's header (local runs, tests), and only looks at POSTs", async () => {
    const cap = { SIGNUP_CAP_PER_HOUR: "1" };
    for (let i = 0; i < 5; i++) expect(await abuseLimit(post(SIGNUP_PATH), cap)).toBeUndefined();
    for (let i = 0; i < 5; i++) {
      expect(await abuseLimit(new Request(`${ORIGIN}${SIGNUP_PATH}`, { method: "GET", headers: { "CF-Connecting-IP": "203.0.113.50" } }), cap)).toBeUndefined();
    }
  });

  it("falls back to 20 an hour when the variable is missing or isn't a number", async () => {
    for (const [i, value] of [undefined, "", "lots", "0"].entries()) {
      const cap = { SIGNUP_CAP_PER_HOUR: value };
      const address = `198.51.100.${i + 1}`;
      for (let n = 0; n < 20; n++) expect(await abuseLimit(from(address), cap), `${String(value)} call ${n + 1}`).toBeUndefined();
      expect((await abuseLimit(from(address), cap))?.status, String(value)).toBe(429);
    }
  });
});

describe("addressKey", () => {
  it("keeps an IPv4 address whole and cuts an IPv6 address to its first four groups", () => {
    expect(addressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(addressKey("::ffff:203.0.113.7")).toBe("::ffff:203.0.113.7");
    expect(addressKey("2001:0DB8:1:2:3:4:5:6")).toBe("2001:db8:1:2");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0");
    expect(addressKey("::1")).toBe("0:0:0:0");
  });
});

// Keep this one last: it uses up the real counter for the rest of the hour.
describe("through the Worker", () => {
  /** Fills a counter to its limit with a few big calls, not a hundred thousand small ones. */
  async function fill(bucket: string, limit: number) {
    for (let weight = limit; weight >= 1; weight = Math.floor(weight / 2)) {
      while ((await serverLimits().checkWindow(bucket, limit, HOUR, weight)).ok) {
        // keep adding this weight until it no longer fits
      }
    }
  }

  it("refuses a registration over the cap before Better Auth sees it, adds no client, and writes one audit line", async () => {
    // The suite's cap is 100,000 an hour (vitest.config.ts).
    await fill("register", 100_000);
    const clients = async () => (await (env as unknown as Env).AUTH_DB.prepare(`SELECT count(*) AS n FROM "oauthClient"`).first<{ n: number }>())!.n;
    const before = await clients();

    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(" ")));

    const response = await exports.default!.fetch(
      new Request(`${ORIGIN}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN },
        body: JSON.stringify({
          client_name: "over the cap",
          redirect_uris: [`${ORIGIN}/callback`],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }),
      }),
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toMatch(/^\d+$/);
    expect(((await response.json()) as Refusal).error_description).toMatch(REGISTRATION_REFUSAL);
    expect(await clients()).toBe(before);

    const audit = lines.filter((line) => line.includes('"event":"auth_refused"'));
    expect(audit).toHaveLength(1);
    expect(JSON.parse(audit[0]!)).toMatchObject({ actor: "anonymous", status: 429, reason: "registration_cap" });
  });
});
