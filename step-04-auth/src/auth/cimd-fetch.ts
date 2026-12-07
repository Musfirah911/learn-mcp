import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * Fetches a Client ID Metadata Document (CIMD) for Better Auth's cimd() plugin.
 *
 * With CIMD, an AI app's client_id is an HTTPS URL, and our auth server fetches
 * that URL to learn the app's name and redirect URIs. Fetching a URL that a
 * stranger chose is a server-side request forgery (SSRF) risk, so this fetcher
 * is deliberately strict.
 *
 * Better Auth ships a Node fetcher (`@better-auth/cimd/node`) that resolves DNS
 * once and pins the address. That needs Node's DNS and socket APIs, which
 * Workers doesn't have. Instead we rely on three things:
 *   1. Workers' own fetch goes out through Cloudflare's network and can't reach
 *      private or internal addresses of ours (we have none to reach anyway).
 *   2. Only HTTPS URLs on public host names are fetched: no IP literals, no
 *      localhost, no credentials in the URL.
 *   3. Redirects are never followed. A 301, 302, 303, 307 or 308 is refused
 *      here with an error (Better Auth would reject it too). A 304 Not Modified is let through,
 *      because Better Auth revalidates a cached document with If-None-Match.
 * On top of this, auth.ts only allows metadata documents from the AI apps we
 * trust (CIMD_ALLOWED_HOSTS), so in practice we fetch from a short list.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (!isFetchableUrl(url)) {
    throw new Error(`Refusing to fetch client metadata from ${url.origin}`);
  }

  // Give up after 5 seconds, or sooner if Better Auth aborts the request.
  const signal = init?.signal
    ? AbortSignal.any([init.signal, AbortSignal.timeout(5_000)])
    : AbortSignal.timeout(5_000);

  const response = await fetch(request, { redirect: "manual", signal });

  // Refuse redirects here, not only in Better Auth: a redirect could point the
  // next hop anywhere, so we never hand one on. 304 is not a redirect: it is the
  // answer to Better Auth's If-None-Match revalidation, so it passes through.
  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new Error(`Client metadata at ${url.origin} answered a ${response.status} redirect; redirects are not followed.`);
  }
  return response;
};

/** Redirect statuses. 304 Not Modified is deliberately not in this list. */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** HTTPS only, a host name (not an IP address or localhost), no user:password@. */
export function isFetchableUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  if (url.username || url.password) return false;

  // Drop one trailing dot: "localhost." is still localhost.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  // IPv6 literals appear in brackets; IPv4 literals are all digits and dots.
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return false;
  // A host name must have a dot, so single-label internal names are refused.
  return host.includes(".");
}

/**
 * True when the client_id URL is on one of the allowed hosts (or a subdomain of
 * one). `allowedHosts` is a comma-separated list, such as "claude.ai,chatgpt.com".
 */
export function isAllowedMetadataHost(clientIdUrl: string, allowedHosts: string): boolean {
  let host: string;
  try {
    const url = new URL(clientIdUrl);
    // A client_id must be an https URL; anything else is refused before the host check.
    if (url.protocol !== "https:") return false;
    host = url.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return allowedHosts
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
    .some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
