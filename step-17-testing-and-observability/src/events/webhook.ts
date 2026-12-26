import { isFetchableUrl } from "../auth/cimd-fetch";

/**
 * Sending a signed webhook to an address a stranger chose.
 *
 * Two jobs: prove to the receiver that a message is ours (the Standard
 * Webhooks signature, with the secret the app gave when it subscribed), and
 * never let that address point our requests somewhere private (SSRF).
 *
 * The address rules, checked when subscribing AND again before every send,
 * because a name can start pointing somewhere else in between:
 *   1. https only, no user:password@, a public host name: no IP address, no
 *      localhost, no internal suffix.
 *   2. Every address the name resolves to is public. One private one refuses it.
 *   3. Redirects are never followed: the next hop would skip rules 1 and 2.
 *
 * Known limit: a Worker can't tell fetch() which IP address to connect to, so
 * a name that changes between our lookup and the connection isn't caught by
 * rule 2. See TENANCY.md.
 */

/** The spec's failure categories. Never anything the endpoint itself said. */
export type DeliveryError = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";

/** `withheld` is set when `beforeSend` said no: nothing was sent, and it was not the address's doing. */
export type SendResult = { ok: true; body: string } | { ok: false; error: DeliveryError; retry: boolean; withheld?: true };

const TIMEOUT_MS = 10_000;
const MAX_URL = 2048;
/** The most of a reply we read: the challenge answer is tiny. */
const MAX_REPLY_BYTES = 4096;
const PRIVATE_SUFFIXES = [".local", ".internal", ".localhost", ".home.arpa", ".lan", ".intranet", ".corp", ".home"];

// ------------------------------------------------------------------ addresses

/** Rule 1: the address itself, with no network. Returns the parsed URL or null. */
export function parseCallbackUrl(value: string): URL | null {
  if (value.length > MAX_URL || !URL.canParse(value)) return null;
  const url = new URL(value);
  if (!isFetchableUrl(url)) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix)) ? null : url;
}

/** True for an IPv4 address anyone on the internet could be at (IANA special-purpose ranges are refused). */
export function isPublicIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false; // this network, private, loopback, multicast and reserved
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, including cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false; // protocol assignments, documentation
  if (a === 192 && b === 88 && c === 99) return false; // old 6to4 relays
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // documentation
  if (a === 203 && b === 0 && c === 113) return false; // documentation
  return true;
}

/** True only for global unicast IPv6 (2000::/3), less the special ranges inside it. Loopback, private and mapped IPv4 all fall outside. */
export function isPublicIPv6(ip: string): boolean {
  if (!/^[0-9a-f:.]+$/i.test(ip) || !ip.includes(":")) return false;
  const groups = ip.split(":");
  const first = parseInt(groups[0] || "0", 16);
  const second = parseInt(groups[1] || "0", 16);
  if (first < 0x2000 || first > 0x3fff) return false;
  if (first === 0x2001 && (second < 0x200 || second === 0xdb8)) return false; // protocol assignments (Teredo too), documentation
  if (first === 0x2002) return false; // 6to4, which can carry a private IPv4 address
  if (first === 0x3fff && second < 0x1000) return false; // documentation
  return true;
}

type DnsReply = { Answer?: { type: number; data: string }[] };

/** Every IPv4 and IPv6 address of a name, from Cloudflare's public resolver over https. */
async function addressesOf(host: string): Promise<{ v4: string[]; v6: string[] }> {
  const ask = async (type: "A" | "AAAA", code: number) => {
    const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error("The name lookup failed.");
    const reply = (await response.json()) as DnsReply;
    // Answers also list the aliases (CNAME) on the way; only addresses count.
    return (reply.Answer ?? []).filter((a) => a.type === code).map((a) => a.data);
  };
  const [v4, v6] = await Promise.all([ask("A", 1), ask("AAAA", 28)]);
  return { v4, v6 };
}

/** Rule 2. "unknown" means the lookup itself failed, or found nothing, and may work later. */
export async function resolvesPublicly(url: URL): Promise<"public" | "private" | "unknown"> {
  try {
    const { v4, v6 } = await addressesOf(url.hostname);
    if (v4.length + v6.length === 0) return "unknown";
    return v4.every(isPublicIPv4) && v6.every(isPublicIPv6) ? "public" : "private";
  } catch {
    return "unknown";
  }
}

// ------------------------------------------------------------------- signing

/** The key inside a Standard Webhooks secret: whsec_ and the base64 of 24 to 64 bytes. Null if it isn't one. */
export function secretBytes(secret: string): Uint8Array<ArrayBuffer> | null {
  const match = /^whsec_([A-Za-z0-9+/]{32,88}={0,2})$/.exec(secret);
  if (!match) return null;
  try {
    const bytes = Uint8Array.from(atob(match[1]!), (c) => c.charCodeAt(0));
    return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
  } catch {
    return null;
  }
}

/** The webhook-signature header: one v1 signature per secret (two while a changed secret is taking over). */
export async function sign(secrets: string[], id: string, timestamp: number, body: string): Promise<string> {
  const signed = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  const signatures = await Promise.all(
    secrets.map(async (secret) => {
      const key = await crypto.subtle.importKey("raw", secretBytes(secret)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
      return `v1,${btoa(String.fromCharCode(...mac))}`;
    }),
  );
  return signatures.join(" ");
}

export type Target = { url: string; secrets: string[]; subscriptionId: string };

/** A random message ID for a message that isn't an event: msg_<type>_<random>. */
const controlId = (type: string): string => `msg_${type}_${crypto.randomUUID().replaceAll("-", "")}`;

/**
 * Checks the address, signs the body now (a retry needs a fresh timestamp) and POSTs it once. Never throws.
 *
 * `beforeSend`, when given, is asked after the address lookups and the signing, as the very last step before
 * the request leaves: those take time, and the person the event is for may have left the company meanwhile.
 * If it answers false nothing is sent and the result is `withheld`. If it throws, nothing is sent either.
 */
export async function postSigned(
  target: Target,
  id: string,
  payload: unknown,
  beforeSend?: () => Promise<boolean>,
): Promise<SendResult> {
  const url = parseCallbackUrl(target.url);
  if (!url) return { ok: false, error: "connection_refused", retry: false };
  const where = await resolvesPublicly(url);
  if (where !== "public") return { ok: false, error: "connection_refused", retry: where === "unknown" };

  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const signature = await sign(target.secrets, id, timestamp, body);
    if (beforeSend && !(await beforeSend())) return { ok: false, error: "connection_refused", retry: false, withheld: true };
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual", // rule 3
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "content-type": "application/json",
        "webhook-id": id,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": signature,
        "x-mcp-subscription-id": target.subscriptionId,
      },
      body,
    });
    if (response.ok) return { ok: true, body: await readStart(response) };
    await response.body?.cancel();
    if (response.status >= 500) return { ok: false, error: "http_5xx", retry: true };
    // 410: the receiver doesn't want this one. 413: it never will. A redirect is refused for good too.
    const final = response.status === 410 || response.status === 413 || response.status < 400;
    return { ok: false, error: "http_4xx", retry: !final };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { ok: false, error: timedOut ? "timeout" : "connection_refused", retry: true };
  }
}

/** The first few KB of a reply, so a huge one can't fill the Worker's memory. */
async function readStart(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  while (read < MAX_REPLY_BYTES) {
    const { done, value } = await reader.read();
    if (done) return text;
    read += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

/**
 * Asks the address whether it wants these messages, before any event is sent:
 * otherwise anyone could point a flood of POSTs at someone else's site. It
 * must send back the random challenge.
 */
export async function verifyEndpoint(target: Target): Promise<{ ok: true } | { ok: false; error: DeliveryError }> {
  const challenge = crypto.randomUUID() + crypto.randomUUID();
  const sent = await postSigned(target, controlId("verification"), { type: "verification", challenge });
  if (!sent.ok) return { ok: false, error: sent.error.startsWith("http_") ? "challenge_failed" : sent.error };
  let answer: unknown;
  try {
    answer = (JSON.parse(sent.body) as { challenge?: unknown } | null)?.challenge;
  } catch {
    answer = undefined;
  }
  return typeof answer === "string" && sameText(answer, challenge) ? { ok: true } : { ok: false, error: "challenge_failed" };
}

/** Tells an address that its updates have ended. Tried once: nothing more is sent whatever it answers. */
export async function sendTerminated(target: Target, error: { code: number; message: string }): Promise<void> {
  await postSigned(target, controlId("terminated"), { type: "terminated", error: { ...error, data: { reason: "Access revoked" } } });
}

/** Compares without stopping at the first difference, so timing gives nothing away. */
function sameText(a: string, b: string): boolean {
  const [x, y] = [new TextEncoder().encode(a), new TextEncoder().encode(b)];
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
}
