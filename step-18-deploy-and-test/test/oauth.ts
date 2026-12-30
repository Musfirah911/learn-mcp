import { env, exports } from "cloudflare:workers";
import { RESOURCE_SCOPES } from "../src/auth/scopes";
import { ensureTenant } from "./tenants";

/**
 * Signs a user in through the real OAuth flow, the way Claude or ChatGPT does,
 * and returns an access token for /mcp. Nothing is faked: the token is issued
 * by our own Better Auth, so tests prove that real tokens pass the guard.
 *
 *   1. sign up (or sign in), which sets a session cookie
 *   2. register a client with Dynamic Client Registration
 *   3. authorize with PKCE: signed in already, so we go straight to consent
 *   4. consent, which redirects back with an authorization code
 *   5. trade the code for an access token
 */

const ORIGIN = "http://localhost";
const REDIRECT_URI = `${ORIGIN}/callback`;
const RESOURCE = `${ORIGIN}/mcp`;

export type SignedInUser = { email: string; userId: string; accessToken: string; scope: string };

/** What a connected app asks for by default: every /mcp scope, as the 401 challenge tells it to. */
export const ALL_SCOPES = ["openid", "offline_access", ...RESOURCE_SCOPES].join(" ");

/** `scope` is the space-separated list the app asks for; the token holds what the user approves. */
export async function signInWithOAuth(email: string, password = "test-password-123", scope = ALL_SCOPES): Promise<SignedInUser> {
  // 1. Sign up, or sign in if this test file already created the user.
  const { userId, cookie } = await openSession(email, password);

  // The Worker refuses a company that isn't in the tenants catalog, so put
  // the user's companies in it as shared, as an operator would at onboarding.
  const { results } = await (env as unknown as Env).AUTH_DB
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .all<{ organizationId: string }>();
  for (const { organizationId } of results) await ensureTenant(organizationId);

  // 2. Register a public client (no secret), as an MCP client would.
  let response = await authPost("/oauth2/register", {
    client_name: "vitest",
    redirect_uris: [REDIRECT_URI],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  await expectOk(response, "client registration");
  const { client_id: clientId } = (await response.json()) as { client_id: string };

  // 3. Authorize with PKCE (S256), asking for a token for our /mcp resource.
  const verifier = randomString();
  const challenge = await sha256Base64Url(verifier);
  const authorizeUrl = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
  authorizeUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "test-state",
    resource: RESOURCE,
  }).toString();
  response = await workerFetch(authorizeUrl, { headers: { Cookie: cookie }, redirect: "manual" });
  const consentUrl = new URL(response.headers.get("Location") ?? "", ORIGIN);
  if (consentUrl.pathname !== "/consent") {
    throw new Error(`Expected a redirect to /consent, got ${response.status} ${consentUrl.href}`);
  }

  // 4. Accept, posting back the signed query the consent page was opened with.
  response = await authPost(
    "/oauth2/consent",
    { accept: true, oauth_query: consentUrl.search.slice(1) },
    { Cookie: cookie },
  );
  await expectOk(response, "consent");
  const { url } = (await response.json()) as { url: string };
  const code = new URL(url, ORIGIN).searchParams.get("code");
  if (!code) throw new Error(`Consent didn't return a code: ${url}`);

  // 5. Exchange the code (with the PKCE verifier) for tokens.
  response = await workerFetch(`${ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  await expectOk(response, "token exchange");
  const { access_token: accessToken, scope: granted } = (await response.json()) as { access_token: string; scope?: string };

  cookies.set(accessToken, cookie);
  return { email, userId, accessToken, scope: granted ?? "" };
}

/** The browser session of the person who connected with a token. An app never has it; the approval page needs it. */
const cookies = new Map<string, string>();
export function cookieOf(accessToken: string): string {
  const cookie = cookies.get(accessToken);
  if (!cookie) throw new Error("No browser session is known for this token. Sign the user in with signInWithOAuth.");
  return cookie;
}

/** Signs someone up, or in if this test file already created them, in a browser: no app, no token, no Postgres. */
export async function openSession(email: string, password = "test-password-123"): Promise<{ userId: string; cookie: string }> {
  let response = await authPost("/sign-up/email", { name: email.split("@")[0], email, password });
  if (response.status !== 200) response = await authPost("/sign-in/email", { email, password });
  await expectOk(response, "sign-in");
  const { user } = (await response.json()) as { user: { id: string } };
  return { userId: user.id, cookie: sessionCookie(response) };
}

function workerFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return exports.default!.fetch(new Request(input, init));
}

function authPost(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return workerFetch(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    // Better Auth checks Origin on cookie-based requests (CSRF protection).
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

async function expectOk(response: Response, step: string): Promise<void> {
  // Registration answers 201 Created; the other steps answer 200.
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`${step} failed with ${response.status}: ${await response.clone().text()}`);
  }
}

/** The session cookie(s) from a sign-in response, ready to send back. */
function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

function randomString(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64Url(bytes);
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64Url(new Uint8Array(digest));
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
