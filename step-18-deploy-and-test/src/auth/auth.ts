import type { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getOrgAdapter, jwt, organization } from "better-auth/plugins";
import type { AuthContext } from "better-auth";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { sso } from "@better-auth/sso";
import { fetchClientMetadataResource, isAllowedMetadataHost } from "./cimd-fetch";
import { RESOURCE_SCOPES } from "./scopes";

/**
 * What the auth module needs from the Worker's environment. It is a plain
 * object rather than `Env`, and this file never imports `cloudflare:workers`,
 * so Better Auth's CLI (`npx auth generate`) can load the same plugin list in
 * Node to generate the database schema.
 */
export type AuthEnv = {
  /** D1 sign-in database. Undefined only when the CLI loads this file. */
  AUTH_DB?: D1Database;
  /** Staging only: the Postgres sign-in database for this request (src/db/stores.ts). */
  AUTH_POOL?: object;
  /** Signs cookies and encrypts the JWT signing keys stored in D1. A secret. */
  BETTER_AUTH_SECRET: string;
  /** This Worker's public origin, such as https://learn-mcp-step-18.<you>.workers.dev */
  BETTER_AUTH_URL: string;
  /** Hosts whose Client ID Metadata Documents we accept, comma-separated. */
  CIMD_ALLOWED_HOSTS: string;
};

/** The MCP endpoint is the protected resource that tokens are issued for. */
export const mcpResource = (env: Pick<AuthEnv, "BETTER_AUTH_URL">): string =>
  `${env.BETTER_AUTH_URL}/mcp`;

/** The custom claim in the access token that names the chosen company. */
export const ORG_CLAIM = "org_id";

/**
 * The organization plugin's options, shared by the plugin and by the member
 * tools (src/company/members.ts), which write through the plugin's own
 * database adapter with these same options.
 */
export const ORGANIZATION_OPTIONS = {
  // Roles built in are owner, admin and member; we use admin and member
  // only, so the creator gets admin.
  creatorRole: "admin",
  // An invitation lasts 48 hours (Better Auth's default, written out).
  invitationExpiresIn: 48 * 60 * 60,
  // The server sends no email, and anyone can sign up with any address. So
  // an invitation is accepted only by a signed-in user whose email matches it
  // AND is verified; Better Auth checks both in /organization/accept-invitation.
  // Without the verified check, whoever registered the invitee's address
  // first could take the invitation. TENANCY.md section 5.
  requireEmailVerificationOnInvitation: true,
} as const;

/**
 * The organization endpoints that stay open, because src/auth/pages.ts calls
 * them from the browser: the company picker (list, set-active) and the
 * invitation page (get, accept, reject).
 */
export const KEPT_ORGANIZATION_PATHS = [
  "/organization/list",
  "/organization/set-active",
  "/organization/get-invitation",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
] as const;

/**
 * The rest of the organization plugin's endpoints, switched off. They answer to
 * any signed-in browser session under Better Auth's own role rules, not ours,
 * and nothing in Stockroom uses them: the member and company tools write
 * through the plugin's database adapter instead (src/company/members.ts), and
 * sign-up creates the personal company with a server-side call, which
 * disabledPaths doesn't touch (it only filters HTTP requests). SECURITY.md R10.
 * test/security-auth.test.ts fails if the plugin gains an endpoint that is on
 * neither this list nor the kept one.
 */
export const DISABLED_ORGANIZATION_PATHS = [
  "/organization/create",
  "/organization/update",
  "/organization/delete",
  "/organization/get-organization",
  "/organization/get-full-organization",
  "/organization/check-slug",
  "/organization/invite-member",
  "/organization/cancel-invitation",
  "/organization/list-invitations",
  "/organization/list-user-invitations",
  "/organization/get-active-member",
  "/organization/get-active-member-role",
  "/organization/list-members",
  "/organization/update-member-role",
  "/organization/remove-member",
  "/organization/leave",
  "/organization/has-permission",
] as const;

/**
 * Better Auth endpoints the Worker never serves. A company's identity provider
 * is linked by Stockroom at onboarding (`npm run sso:link`), never through the
 * API: every user here is the admin of their own personal company and could
 * create more, so "only an org admin may register a provider" protects
 * nothing. A provider registered by anyone could claim a customer's email
 * domain and catch its staff's sign-ins. TENANCY.md section 6.
 */
export const DISABLED_AUTH_PATHS = [
  "/sso/register",
  "/sso/update-provider",
  "/sso/delete-provider",
  "/sso/request-domain-verification",
  "/sso/verify-domain",
  ...DISABLED_ORGANIZATION_PATHS,
] as const;

/**
 * The scopes the server knows. offline_access lets clients get refresh tokens;
 * the rest are /mcp's own (src/auth/scopes.ts), one per kind of tool.
 */
const SCOPES = ["openid", "profile", "email", "offline_access", ...RESOURCE_SCOPES];

/**
 * Builds Better Auth for one request.
 *
 * Called per request from the Worker, never cached at module level: the
 * instance is cheap to build, and building it per request means no request can
 * ever see another's state.
 */
export function createAuth(env: AuthEnv, schemaDatabase?: DatabaseSync) {
  const db = env.AUTH_DB;

  /** The organization plugin's own reads, the same code its endpoints use. */
  const orgReads = (context: unknown) => getOrgAdapter(context as AuthContext, ORGANIZATION_OPTIONS);

  const createOwnCompany = async (user: { id: string; name: string; email: string }): Promise<void> => {
    await auth.api.createOrganization({
      body: {
        name: `${user.name || user.email}'s company`,
        slug: personalSlug(user.id),
        userId: user.id,
      },
    });
  };

  /**
   * True when a new account was created from an invitation that is really theirs. The browser
   * sends only the invitation's ID, to look it up: that it exists, is still pending, hasn't
   * expired and names this exact email is all read from the database here. Joining still
   * happens in accept-invitation, with its verified-email check.
   */
  const hasValidInvitation = async (context: unknown, invitationId: unknown, email: string): Promise<boolean> => {
    if (typeof invitationId !== "string" || !invitationId) return false;
    const invitation = await orgReads(context).findInvitationById(invitationId);
    return (
      !!invitation &&
      invitation.status === "pending" &&
      new Date(invitation.expiresAt) > new Date() &&
      invitation.email.toLowerCase() === email.toLowerCase()
    );
  };

  /**
   * An invited person who never accepted has no company and couldn't connect. Once nothing is
   * pending for them, give them the company an ordinary sign-up would have. Narrow on purpose:
   * only a password account (not SSO staff) that was invited and never had a company of its own.
   */
  const createOwnCompanyIfStranded = async (user: { id: string; name: string; email: string }): Promise<void> => {
    if ((await membershipOrgIds(db, user.id)).length > 0) return;
    const context = await auth.$context;
    const org = orgReads(context);
    const invitations = await org.listUserInvitations(user.email.toLowerCase());
    if (invitations.length === 0) return;
    if (invitations.some((i) => i.status === "pending" && new Date(i.expiresAt) > new Date())) return;
    if (await org.findOrganizationBySlug(personalSlug(user.id))) return;
    const accounts = await context.internalAdapter.findAccounts(user.id);
    if (!accounts.some((account) => account.providerId === "credential")) return;
    await createOwnCompany(user);
  };

  const auth = betterAuth({
    // The D1 binding itself: Better Auth recognises a D1Database and uses SQLite SQL.
    // Only the schema CLI passes schemaDatabase, an empty in-memory SQLite to diff against.
    database: schemaDatabase ?? (env.AUTH_POOL as D1Database | undefined) ?? db,
    // Signs session cookies and the signed OAuth query, and encrypts private JWT keys.
    secret: env.BETTER_AUTH_SECRET,
    // Public origin, used for redirects, the token issuer and the metadata URLs.
    baseURL: env.BETTER_AUTH_URL,
    // Better Auth's own API lives under /api/auth (the default, written out for clarity).
    basePath: "/api/auth",
    disabledPaths: [...DISABLED_AUTH_PATHS],

    // Users sign in with email and password, so there are no social login apps
    // or extra secrets. autoSignIn signs a new user in straight after sign-up.
    emailAndPassword: { enabled: true, autoSignIn: true },

    databaseHooks: {
      user: {
        create: {
          // A new user gets a personal company, as its admin. Two exceptions.
          // Staff who arrive through their company's SSO: the plugin makes them
          // a member of that company (organizationProvisioning below). And
          // someone creating an account from a valid invitation: they join the
          // inviting company only, when they accept.
          after: async (user, context): Promise<void> => {
            if (isSsoSignIn(context?.path)) return;
            const invitationId = (context?.body as { invitationId?: unknown } | undefined)?.invitationId;
            if (context && (await hasValidInvitation(context.context, invitationId, user.email))) return;
            await createOwnCompany(user);
          },
        },
      },
    },

    plugins: [
      // Companies (tenants), members, roles and invitations.
      organization(ORGANIZATION_OPTIONS),

      // Issues access tokens as signed JWTs (keys stored in D1, encrypted with
      // the secret) and publishes the public keys at /api/auth/jwks, so the
      // /mcp guard can verify a token without a database lookup.
      jwt(),

      // The OAuth 2.1 authorization server for MCP. It is built on Better
      // Auth's oauthProvider(), so we never add oauthProvider() as well.
      mcp({
        // RFC 8707 resource: every token is audience-bound to our /mcp URL, and
        // this is published in /.well-known/oauth-protected-resource.
        resource: mcpResource(env),
        // Our own pages, in src/auth/pages.ts.
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: SCOPES,

        // Dynamic Client Registration: the spec's deprecated fallback for
        // clients that don't support CIMD yet (the MCP Inspector, older
        // clients). Open registration is what DCR means for MCP: a client
        // registers itself before any user has signed in. A registered client
        // still gets nothing until a user signs in and consents.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // Redirect URIs must be https. The one exception: while this server
        // runs on localhost (`npm run dev`), allow http://localhost and
        // 127.0.0.1 so the MCP Inspector can sign in locally. The deployed
        // Worker has an https BETTER_AUTH_URL, so this never applies there.
        allowInsecureRedirectUri: (url) =>
          isLoopback(new URL(env.BETTER_AUTH_URL)) && isLoopback(url),

        // After sign-in and before consent, the user picks which company this
        // connection is for. The choice is stored as the consent's referenceId
        // and put into the token by customAccessTokenClaims below.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            await createOwnCompanyIfStranded(user);
            const orgIds = await membershipOrgIds(db, user.id);
            if (orgIds.length === 1) return false; // only one company: no question to ask
            if (!isContinuation) return true;
            // The client sends "continue", so check the choice is real.
            return !orgIds.includes(activeOrgId(session) ?? "");
          },
          consentReferenceId: async ({ user, session }) => {
            const orgIds = await membershipOrgIds(db, user.id);
            const chosen = orgIds.length === 1 ? orgIds[0] : activeOrgId(session);
            if (!chosen || !orgIds.includes(chosen)) {
              throw new Error("Pick a company you belong to before connecting.");
            }
            return chosen;
          },
        },

        // Puts the chosen company into every access token as org_id. The /mcp
        // guard still re-checks membership and role on every request, so a
        // removed user loses access at once even with a valid token.
        customAccessTokenClaims: ({ referenceId }) =>
          referenceId ? { [ORG_CLAIM]: referenceId } : {},
      }),

      // Client ID Metadata Documents: the preferred way, in MCP 2026-07-28, for
      // an AI app to identify itself. Its client_id is an HTTPS URL that we fetch.
      cimd({
        fetchClientMetadataResource,
        // Apply the MCP 2026-07-28 rules: client_name and redirect_uris required.
        metadataProfile: "mcp-2026-07-28",
        // Fetch documents only from the AI apps we trust (see cloudflare.config.ts).
        isMetadataDocumentUrlAllowed: (clientIdUrl) =>
          isAllowedMetadataHost(clientIdUrl, env.CIMD_ALLOWED_HOSTS),
      }),

      // Single sign-on with a company's own identity provider (OIDC here).
      // Each provider row names one organization, so whoever signs in through
      // it becomes a member of that company. SSO proves who someone is; the
      // membership table, re-read on every /mcp request, still decides what
      // they may do. TENANCY.md section 6.
      sso({
        organizationProvisioning: {
          // New SSO staff join as members. The plugin adds a membership only
          // when there is none, so an existing admin stays admin, and it skips
          // anyone with a pending invitation, whose invitation's role wins.
          defaultRole: "member",
        },
        // Provider registration is off (see DISABLED_AUTH_PATHS); this is the
        // plugin's own switch for the same thing, kept as a second lock.
        providersLimit: 0,
        // Not set, on purpose: trustEmailVerified (deprecated, and a takeover
        // risk) and domainVerification (needs a DNS record on the company's
        // domain; turn it on for real customers, who own theirs).
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

/** True for http://localhost and http://127.0.0.1 (any port). */
function isLoopback(url: URL): boolean {
  return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
}

/**
 * True when Better Auth is creating a user inside an SSO callback: the OIDC
 * callback (/sso/callback/...) or the SAML one (/sso/saml2/sp/acs/...).
 */
export function isSsoSignIn(path: string | undefined): boolean {
  return path?.startsWith("/sso/") ?? false;
}

/** Slugs must be unique, and the user ID already is. */
const personalSlug = (userId: string): string => `personal-${userId.toLowerCase()}`;

/** The organization plugin keeps the selected company on the session. */
function activeOrgId(session: Record<string, unknown>): string | undefined {
  const id = session["activeOrganizationId"];
  return typeof id === "string" && id ? id : undefined;
}

/** The IDs of every company the user is a member of, read fresh from D1. */
async function membershipOrgIds(db: D1Database | undefined, userId: string): Promise<string[]> {
  if (!db) return [];
  const { results } = await db
    .prepare(`SELECT "organizationId" FROM "member" WHERE "userId" = ?`)
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((row) => row.organizationId);
}
