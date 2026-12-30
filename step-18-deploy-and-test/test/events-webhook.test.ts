import { afterEach, describe, expect, it, vi } from "vitest";
import { EVENT_MESSAGES } from "../src/events/messages";
import { eventMatches, parseArguments, parsePayload } from "../src/events/schema";
import { isPublicIPv4, isPublicIPv6, parseCallbackUrl, postSigned, secretBytes, sign, verifyEndpoint } from "../src/events/webhook";
import { SECRET, fakeInternet } from "./event-helpers";

// Signing and address checks on their own: no database, and no real network.

const target = { url: "https://hooks.example.com/in", secrets: [SECRET], subscriptionId: "sub_1" };

afterEach(() => void vi.restoreAllMocks());

describe("the callback address", () => {
  it("accepts a public https address", () => {
    expect(parseCallbackUrl("https://hooks.example.com/in?x=1")?.hostname).toBe("hooks.example.com");
  });

  it.each([
    "http://hooks.example.com/in",
    "https://user:pass@hooks.example.com/",
    "https://localhost/",
    "https://127.0.0.1/",
    "https://0x7f.1/", // the same address, written to slip past a text check
    "https://2130706433/",
    "https://[::1]/",
    "https://[fd00::1]/",
    "https://printer.local/",
    "https://db.prod.internal/",
    "https://intranet/",
    "ftp://hooks.example.com/",
    "not a url",
  ])("refuses %s", (url) => expect(parseCallbackUrl(url)).toBeNull());

  it("tells public addresses from private ones", () => {
    for (const ip of ["8.8.8.8", "104.16.0.1", "172.32.0.1", "192.169.0.1"]) expect(isPublicIPv4(ip), ip).toBe(true);
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "1.2.3", "junk"])
      expect(isPublicIPv4(ip), ip).toBe(false);
    for (const ip of ["2606:4700::1111", "2a00:1450:4001::200e"]) expect(isPublicIPv6(ip), ip).toBe(true);
    for (const ip of ["::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:10.0.0.1", "2001:db8::1", "2002:a00:1::", "64:ff9b::a00:1", "junk"])
      expect(isPublicIPv6(ip), ip).toBe(false);
  });

  it("sends nothing to a public name that points at a private address, even one among several", async () => {
    const net = fakeInternet({ dns: { "hooks.example.com": ["93.184.216.34", "10.0.0.5"] } });
    expect(await postSigned(target, "msg_1", {})).toEqual({ ok: false, error: "connection_refused", retry: false });
    expect(net.posts).toHaveLength(0);
  });

  it("doesn't follow a redirect", async () => {
    const net = fakeInternet({ reply: () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } }) });
    expect(await postSigned(target, "msg_1", {})).toEqual({ ok: false, error: "http_4xx", retry: false });
    expect(net.posts).toHaveLength(1);
    expect(net.posts[0]!.redirect).toBe("manual");
  });

  it("retries what may pass, and not a 410 or 413", async () => {
    const outcome = async (status: number) => {
      vi.restoreAllMocks();
      fakeInternet({ reply: () => new Response(null, { status }) });
      return postSigned(target, "msg_1", {});
    };
    expect(await outcome(503)).toEqual({ ok: false, error: "http_5xx", retry: true });
    expect(await outcome(404)).toEqual({ ok: false, error: "http_4xx", retry: true });
    expect(await outcome(410)).toMatchObject({ retry: false });
    expect(await outcome(413)).toMatchObject({ retry: false });
  });
});

describe("the signature", () => {
  it("matches the Standard Webhooks project's own published example", async () => {
    // From the Standard Webhooks reference libraries' tests.
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const signature = await sign([secret], "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("verifies against an independent HMAC over what was really sent, and not with another secret", async () => {
    const net = fakeInternet({});
    await postSigned(target, "msg_abc", { eventId: "evt_1" });
    const sent = net.posts[0]!;
    expect(await net.verify(sent, SECRET)).toBe(true);
    expect(await net.verify(sent, `whsec_${btoa("another-secret-of-32-bytes-long!")}`)).toBe(false);
    expect(await net.verify({ ...sent, body: sent.body.replace("evt_1", "evt_2") }, SECRET)).toBe(false);
    expect(sent.headers.get("webhook-id")).toBe("msg_abc");
    expect(sent.headers.get("x-mcp-subscription-id")).toBe("sub_1");
  });

  it("accepts only a whsec_ secret of 24 to 64 bytes", () => {
    expect(secretBytes(SECRET)).toHaveLength(32);
    const of = (n: number) => `whsec_${btoa("x".repeat(n))}`;
    expect(secretBytes(of(24))).toHaveLength(24);
    expect(secretBytes(of(64))).toHaveLength(64);
    for (const bad of [of(23), of(65), SECRET.slice(6), "whsec_", "whsec_not base64!", "password"]) expect(secretBytes(bad), bad).toBeNull();
  });
});

describe("the challenge", () => {
  it("passes only when the address sends the same challenge back", async () => {
    fakeInternet({});
    expect(await verifyEndpoint(target)).toEqual({ ok: true });
    for (const reply of ["{}", "ok", "null", '{"challenge":"guess"}', '{"challenge":5}']) {
      vi.restoreAllMocks();
      fakeInternet({ reply: () => new Response(reply) });
      expect(await verifyEndpoint(target), reply).toEqual({ ok: false, error: "challenge_failed" });
    }
  });
});

describe("event schemas", () => {
  it("refuses arguments it doesn't define, such as a company ID", () => {
    expect(parseArguments("order.created", { org_id: "x" }).success).toBe(false);
    expect(parseArguments("sales.threshold_reached", { month: "2026-12" }).success).toBe(false);
    expect(parseArguments("order.created", undefined).success).toBe(true);
  });

  it("holds the largest target the playbook allows", () => {
    expect(parsePayload("sales.threshold_reached", { month: "2026-12", total: 2e12, threshold: 1e12 }).success).toBe(true);
  });

  it("filters orders by total", () => {
    const event = { name: "order.created" as const, data: { total: 100 } };
    expect(eventMatches("order.created", { min_total: 100 }, event)).toBe(true);
    expect(eventMatches("order.created", { min_total: 100.01 }, event)).toBe(false);
    expect(eventMatches("sales.threshold_reached", {}, event)).toBe(false);
  });
});

describe("the messages people see", () => {
  it("has no codes, jargon or raw error text", () => {
    for (const entry of Object.values(EVENT_MESSAGES)) {
      const text = typeof entry === "string" ? entry : entry.message;
      expect(text).toMatch(/^[A-Z].*\.$/);
      expect(text).not.toMatch(/Error|null|undefined|JSON|RPC|SQL|HTTP \d|-\d{4,}|webhook|cursor|queue|whsec/i);
    }
  });
});
