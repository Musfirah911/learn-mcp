import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DISABLED_AUTH_PATHS, isSsoSignIn } from "../src/auth/auth";
import { type OidcDiscovery, SsoLinkInput, buildLinkSql, buildUnlinkSql } from "../scripts/sso-provider-row";

/**
 * Per-company SSO (TENANCY.md section 6). What can be proved without a real
 * identity provider: nobody can register a provider through the API, the
 * operator's link SQL refuses the wrong owner or a claimed domain, and a
 * linked company's staff are sent to their own provider with the AI app's
 * authorization carried along. The callback itself (membership as member, no
 * personal company) needs a real provider and is checked by hand.
 */

const ORIGIN = "http://localhost";
const db = (env as unknown as Env).AUTH_DB;

const IDP: OidcDiscovery = {
  issuer: "https://idp.acme.example",
  authorization_endpoint: "https://idp.acme.example/oauth2/authorize",
  token_endpoint: "https://idp.acme.example/oauth2/token",
  jwks_uri: "https://idp.acme.example/oauth2/keys",
  userinfo_endpoint: "https://idp.acme.example/oauth2/userinfo",
};

function workerFetch(input: string, init?: RequestInit): Promise<Response> {
  return exports.default!.fetch(new Request(input, init));
}

function authPost(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return workerFetch(`${ORIGIN}/api/auth${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", Origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}

/** Signs up a password user; returns their ID, personal company and session cookie. */
async function signUp(email: string): Promise<{ userId: string; orgId: string; cookie: string }> {
  const response = await authPost("/sign-up/email", { name: email.split("@")[0], email, password: "test-password-123" });
  expect(response.status).toBe(200);
  const { user } = (await response.json()) as { user: { id: string } };
  const member = await db
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(user.id)
    .first<{ organizationId: string }>();
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { userId: user.id, orgId: member!.organizationId, cookie };
}

/** Runs the operator's link SQL the way `wrangler d1 execute` would; returns rows written. */
async function link(input: Omit<SsoLinkInput, "clientSecret">): Promise<number> {
  const parsed = SsoLinkInput.parse({ ...input, clientSecret: "test-secret" });
  const result = await db.prepare(buildLinkSql(parsed, IDP, crypto.randomUUID())).run();
  return result.meta.changes;
}

describe("SSO provider registration", () => {
  it("is refused through the API, even for a company's own admin", async () => {
    const admin = await signUp("sso-admin-api@acme.example");
    for (const path of DISABLED_AUTH_PATHS) {
      const response = await authPost(path, { providerId: "acme", organizationId: admin.orgId }, { Cookie: admin.cookie });
      expect(response.status, path).toBe(404);
    }
    const { n } = (await db.prepare(`SELECT count(*) AS n FROM "ssoProvider"`).first<{ n: number }>())!;
    expect(n).toBe(0);
  });

  it("links only for an admin of that very company, and only an unclaimed domain", async () => {
    const admin = await signUp("sso-owner@globex.example");
    const other = await signUp("sso-other@initech.example");
    // A member (not admin) of Globex.
    await db
      .prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), admin.orgId, other.userId, new Date().toISOString())
      .run();
    const base = { orgId: admin.orgId, providerId: "globex-idp", domain: "globex.example", clientId: "client-1" };

    expect(await link({ ...base, ownerEmail: "sso-other@initech.example" })).toBe(0); // a member, not admin
    expect(await link({ ...base, orgId: other.orgId, ownerEmail: "sso-owner@globex.example" })).toBe(0); // not their company
    expect(await link({ ...base, ownerEmail: "sso-owner@globex.example" })).toBe(1);
    // A second provider can't claim the same domain, even for its own admin's company.
    expect(await link({ ...base, orgId: other.orgId, providerId: "initech-idp", ownerEmail: "sso-other@initech.example" })).toBe(0);

    const row = await db
      .prepare(`SELECT "organizationId", "oidcConfig" FROM "ssoProvider" WHERE "providerId" = 'globex-idp'`)
      .first<{ organizationId: string; oidcConfig: string }>();
    expect(row?.organizationId).toBe(admin.orgId);
    expect(JSON.parse(row!.oidcConfig)).toMatchObject({ pkce: true, tokenEndpoint: IDP.token_endpoint });

    await db.prepare(buildUnlinkSql("globex-idp")).run();
    expect(await db.prepare(`SELECT 1 FROM "ssoProvider" WHERE "providerId" = 'globex-idp'`).first()).toBeNull();
  });

  it("rejects input that isn't a provider name or a domain", () => {
    const good = { orgId: "o", ownerEmail: "a@b.example", providerId: "acme", domain: "acme.example", clientId: "c", clientSecret: "s" };
    expect(SsoLinkInput.safeParse(good).success).toBe(true);
    expect(SsoLinkInput.safeParse({ ...good, providerId: "acme'; DROP TABLE user;--" }).success).toBe(false);
    expect(SsoLinkInput.safeParse({ ...good, domain: "acme.example' OR '1'='1" }).success).toBe(false);
    expect(SsoLinkInput.safeParse({ ...good, orgId: "o", extra: "x" }).success).toBe(false);
  });
});

describe("signing in with your company", () => {
  it("answers 'no provider' for a domain no company has linked", async () => {
    const response = await authPost("/sign-in/sso", { email: "someone@unlinked.example", callbackURL: "/sign-in" });
    expect(response.status).toBe(404);
  });

  it("sends a linked company's staff to their own provider, carrying the AI app's authorization", async () => {
    const admin = await signUp("sso-admin@hooli.example");
    expect(await link({ orgId: admin.orgId, ownerEmail: "sso-admin@hooli.example", providerId: "hooli-idp", domain: "hooli.example", clientId: "hooli-client" })).toBe(1);

    // An AI app starts connecting: with no session, the server sends it to /sign-in with a signed query.
    const register = await authPost("/oauth2/register", {
      client_name: "vitest-sso",
      redirect_uris: [`${ORIGIN}/callback`],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    });
    const { client_id: clientId } = (await register.json()) as { client_id: string };
    const authorize = new URL(`${ORIGIN}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: `${ORIGIN}/callback`,
      scope: "openid",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      state: "s",
      resource: `${ORIGIN}/mcp`,
    }).toString();
    const toSignIn = await workerFetch(authorize.href, { redirect: "manual" });
    const signInUrl = new URL(toSignIn.headers.get("Location") ?? "", ORIGIN);
    expect(signInUrl.pathname).toBe("/sign-in");

    // The sign-in page posts the work email with that query, as src/auth/pages.ts does.
    const response = await authPost("/sign-in/sso", {
      email: "new.hire@hooli.example",
      providerType: "oidc",
      callbackURL: "/sign-in",
      oauth_query: signInUrl.search.slice(1),
    });
    expect(response.status).toBe(200);
    const { url } = (await response.json()) as { url: string };
    const idp = new URL(url);
    expect(`${idp.origin}${idp.pathname}`).toBe(IDP.authorization_endpoint);
    expect(idp.searchParams.get("client_id")).toBe("hooli-client");
    expect(idp.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/sso/callback/hooli-idp`);
    expect(idp.searchParams.get("code_challenge_method")).toBe("S256");

    // A tampered query is refused rather than carried through the provider.
    const tampered = await authPost("/sign-in/sso", {
      email: "new.hire@hooli.example",
      callbackURL: "/sign-in",
      oauth_query: signInUrl.search.slice(1).replace("scope=openid", "scope=openid+email"),
    });
    expect(tampered.status).toBe(400);
  });
});

describe("isSsoSignIn", () => {
  it("is true only for the SSO callbacks, where no personal company is made", () => {
    expect(isSsoSignIn("/sso/callback/:providerId")).toBe(true);
    expect(isSsoSignIn("/sso/saml2/sp/acs/:providerId")).toBe(true);
    expect(isSsoSignIn("/sign-up/email")).toBe(false);
    expect(isSsoSignIn(undefined)).toBe(false);
  });
});
