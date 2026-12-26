import { auditRefusal } from "../audit";
import { serverLimits } from "../state/stub";
import { safeConsole } from "../observability";

/**
 * Caps on the two public doors that cost money or create things, checked in src/index.ts before the request
 * reaches Better Auth (SECURITY.md R9):
 *
 *   - POST /api/auth/oauth2/register (Dynamic Client Registration, open to anyone): ONE cap for the whole
 *     server, 200 in any rolling hour. It is global, not per address, because Claude and ChatGPT probably
 *     register from their own shared servers, so one address could stand for every real user. Claude and
 *     ChatGPT use CIMD when they can (the metadata allows it), and a CIMD connection never registers, so the
 *     cap only ever limits the fallback. Accepted trade-off: someone can use up the cap and block new
 *     registrations until the hour rolls over; CIMD connections keep working.
 *   - POST /api/auth/sign-up/email: 20 in any rolling hour per address. Sign-ups come from people's own
 *     browsers, so an address is a fair unit here. Only a hash of the address is stored, and an IPv6 address
 *     counts by its /64, so rotating through a network's addresses doesn't get around it.
 *
 * Both counters live in the one UserState object named server:limits (src/state/stub.ts): no new resource.
 */

const HOUR_MS = 60 * 60_000;
const DEFAULT_REGISTRATION_CAP = 200;
const DEFAULT_SIGNUP_CAP = 20;

export const REGISTER_PATH = "/api/auth/oauth2/register";
export const SIGNUP_PATH = "/api/auth/sign-up/email";

export type AbuseEnv = { REGISTRATION_CAP_PER_HOUR?: string; SIGNUP_CAP_PER_HOUR?: string };

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** The address as the counter should see it: an IPv6 address by its /64, anything else as it is. */
export function addressKey(address: string): string {
  // An IPv4 address, or an IPv4-mapped IPv6 one, stays whole.
  if (!address.includes(":") || address.includes(".")) return address.toLowerCase();
  const [head = "", tail = ""] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const gap = address.includes("::") ? Math.max(0, 8 - front.length - back.length) : 0;
  const groups = [...front, ...Array<string>(gap).fill("0"), ...back];
  return groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":");
}

async function hashed(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 429 with a plain sentence. `message` is there too, because the sign-up page shows that key. */
function tooMany(description: string, retryAfterSeconds: number): Response {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  const full = `${description} Please try again in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  return Response.json(
    { error: "too_many_requests", error_description: full, message: full },
    { status: 429, headers: { "Retry-After": String(Math.max(1, retryAfterSeconds)) } },
  );
}

/**
 * The reply to send instead of passing the request on, or undefined to let it go on. Only POSTs to the two
 * paths above are counted; everything else (including every CIMD sign-in step) is never touched. If the
 * counter itself can't be reached it logs a code and lets the request through: a broken limiter must not
 * lock everyone out of signing in.
 */
export async function abuseLimit(request: Request, env: AbuseEnv): Promise<Response | undefined> {
  if (request.method !== "POST") return undefined;
  const { pathname } = new URL(request.url);

  try {
    if (pathname === REGISTER_PATH) {
      const check = await serverLimits().checkWindow("register", positiveInteger(env.REGISTRATION_CAP_PER_HOUR, DEFAULT_REGISTRATION_CAP), HOUR_MS);
      if (check.ok) return undefined;
      auditRefusal({ status: 429, reason: "registration_cap" });
      return tooMany("Too many apps have tried to connect to Stockroom in the last hour, so no more can be added right now. Nothing was set up.", check.retryAfterSeconds);
    }

    if (pathname === SIGNUP_PATH) {
      // Cloudflare sets this header. Without it (local runs and tests) there is no address to count.
      const address = request.headers.get("CF-Connecting-IP");
      if (!address) return undefined;
      const check = await serverLimits().checkWindow(
        `signup:${await hashed(addressKey(address))}`,
        positiveInteger(env.SIGNUP_CAP_PER_HOUR, DEFAULT_SIGNUP_CAP),
        HOUR_MS,
      );
      if (check.ok) return undefined;
      auditRefusal({ status: 429, reason: "signup_cap" });
      return tooMany("Too many accounts were created from your network in the last hour, so another can't be made right now. Nothing was created.", check.retryAfterSeconds);
    }
  } catch (error) {
    safeConsole.error(JSON.stringify({ event: "abuse_limit_unavailable", code: error instanceof Error ? error.name : "unknown" }));
  }
  return undefined;
}
