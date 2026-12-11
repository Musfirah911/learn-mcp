// Builds the SQL that links one company's OIDC identity provider to its
// organization in D1: the same row the SSO plugin's /sso/register would write
// (src/auth/auth.ts disables that endpoint; TENANCY.md section 6 says why).
//
// Pure code with no Node or Worker imports, so scripts/sso-link.ts (Node) and
// test/sso.test.ts (the Workers runtime) use the same function.

import { z } from "zod";

/** What Stockroom's operator gives at onboarding, checked before any SQL is built. */
export const SsoLinkInput = z.strictObject({
  /** The company (organization ID) whose staff sign in through this provider. */
  orgId: z.string().min(1).max(100),
  /** An existing admin of that company, recorded as the provider's owner. */
  ownerEmail: z.email().max(254),
  /** Our name for the provider, used in its callback URL. */
  providerId: z.string().regex(/^[a-z0-9][a-z0-9-]{2,39}$/, "lowercase letters, digits and dashes, 3 to 40 long"),
  /** The company's email domain, which routes "sign in with your company" to this provider. */
  domain: z.string().toLowerCase().regex(/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/, "a domain such as acme.example"),
  clientId: z.string().min(1).max(500),
  clientSecret: z.string().min(1).max(500),
});
export type SsoLinkInput = z.infer<typeof SsoLinkInput>;

const httpsUrl = z.url({ protocol: /^https$/ });

/** The parts of the provider's /.well-known/openid-configuration we use. */
export const OidcDiscovery = z.object({
  issuer: httpsUrl,
  authorization_endpoint: httpsUrl,
  token_endpoint: httpsUrl,
  jwks_uri: httpsUrl,
  userinfo_endpoint: httpsUrl.optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
});
export type OidcDiscovery = z.infer<typeof OidcDiscovery>;

/**
 * The INSERT for one provider row. It writes nothing unless the owner is an
 * admin of that very company and no provider already claims the domain, so a
 * typo in --org can't link the provider to a company the owner doesn't run,
 * and two companies can never share a domain (sign-in by email would be
 * ambiguous). The caller checks that exactly one row was written.
 */
export function buildLinkSql(input: SsoLinkInput, discovery: OidcDiscovery, rowId: string): string {
  const oidcConfig = {
    issuer: discovery.issuer,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    // Every endpoint is stored, so the plugin never runs discovery at sign-in
    // (which would need the provider's origin in Better Auth's trustedOrigins).
    authorizationEndpoint: discovery.authorization_endpoint,
    tokenEndpoint: discovery.token_endpoint,
    jwksEndpoint: discovery.jwks_uri,
    userInfoEndpoint: discovery.userinfo_endpoint,
    discoveryEndpoint: `${discovery.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`,
    tokenEndpointAuthentication: tokenAuthMethod(discovery.token_endpoint_auth_methods_supported),
    pkce: true,
    scopes: ["openid", "email", "profile"],
    overrideUserInfo: false,
  };
  return `INSERT INTO "ssoProvider" ("id", "issuer", "oidcConfig", "samlConfig", "userId", "providerId", "organizationId", "domain")
SELECT ${sql(rowId)}, ${sql(discovery.issuer)}, ${sql(JSON.stringify(oidcConfig))}, NULL, u."id", ${sql(input.providerId)}, m."organizationId", ${sql(input.domain)}
FROM "user" u JOIN "member" m ON m."userId" = u."id"
WHERE lower(u."email") = lower(${sql(input.ownerEmail)})
  AND m."organizationId" = ${sql(input.orgId)}
  AND m."role" IN ('admin', 'owner')
  AND NOT EXISTS (SELECT 1 FROM "ssoProvider" WHERE "domain" = ${sql(input.domain)});`;
}

/** Removes one provider. Its staff keep their accounts and memberships. */
export function buildUnlinkSql(providerId: string): string {
  return `DELETE FROM "ssoProvider" WHERE "providerId" = ${sql(providerId)};`;
}

/** The URL to register at the identity provider as the app's redirect (callback) URI. */
export function callbackUrl(origin: string, providerId: string): string {
  return `${origin.replace(/\/$/, "")}/api/auth/sso/callback/${providerId}`;
}

/** The plugin's own choice: basic unless the provider only offers post. */
function tokenAuthMethod(supported: string[] | undefined): "client_secret_basic" | "client_secret_post" {
  if (!supported || supported.includes("client_secret_basic")) return "client_secret_basic";
  if (supported.includes("client_secret_post")) return "client_secret_post";
  throw new Error(`The provider offers none of client_secret_basic or client_secret_post (it offers ${supported.join(", ")}).`);
}

/**
 * A SQL string literal. `wrangler d1 execute --file` takes no bound
 * parameters, so values are quoted here; every value was checked by the
 * schemas above, and doubling single quotes is SQLite's only escape.
 */
function sql(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
