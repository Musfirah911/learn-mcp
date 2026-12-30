-- 0002: the SSO plugin's table (@better-auth/sso), as `npm run auth:generate` makes it.
-- One row per company identity provider. organizationId links the provider to the
-- company its staff join; rows are written only by `npm run sso:link`
-- (scripts/sso-link.ts), because the registration endpoints are disabled.
-- oidcConfig is JSON and holds the provider's client secret, like the plugin's own
-- rows: this database is sign-in data only, and nothing outside the Worker reads it.
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);
