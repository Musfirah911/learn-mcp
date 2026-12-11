// Links (or unlinks) one company's OIDC identity provider, at onboarding, as
// Stockroom's operator. Companies can't do this themselves: the plugin's
// registration endpoints are disabled (TENANCY.md section 6).
//
//   npm run sso:link -- --org <company ID> --owner <admin email> --issuer <https URL>
//                       --domain <email domain> --provider-id <name> --client-id <id> [--remote]
//   npm run sso:unlink -- --provider-id <name> [--remote]
//
// The client secret is read from SSO_CLIENT_SECRET in .env (git-ignored), never
// from the command line, so it stays out of your shell history. Without
// --remote it writes to the local D1 that `npm run dev` uses.
//
// Before linking, create an app at the identity provider (an OIDC "web" app
// with the authorization code flow) whose redirect URIs are the ones
//   npm run sso:callback -- --provider-id <name> --origin <your Worker's https URL>
// prints.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OidcDiscovery, SsoLinkInput, buildLinkSql, buildUnlinkSql, callbackUrl } from "./sso-provider-row.ts";

const DATABASE = "learn-mcp-step-09-auth";
const argv = process.argv.slice(2);
const command = argv[0];
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const remote = argv.includes("--remote");

try {
  if (command === "link") await link();
  else if (command === "unlink") unlink();
  else if (command === "callback") printCallback();
  else throw new Error("Usage: sso-link.ts link | unlink | callback (see the comment at the top of the file)");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

/** The redirect URI to give the identity provider, for local dev and the deployed Worker. */
function printCallback(): void {
  const providerId = required("provider-id");
  console.log(`Local:    ${callbackUrl("http://localhost:8787", providerId)}`);
  console.log(`Deployed: ${callbackUrl(required("origin"), providerId)}`);
}

async function link(): Promise<void> {
  const issuer = required("issuer");
  const input = SsoLinkInput.parse({
    orgId: option("org"),
    ownerEmail: option("owner"),
    providerId: option("provider-id"),
    domain: option("domain"),
    clientId: option("client-id"),
    clientSecret: process.env["SSO_CLIENT_SECRET"],
  });

  // Discovery happens here, once, on the operator's machine. The issuer the
  // document names must be exactly the one we were given (OpenID Connect
  // Discovery, section 4.3), or a look-alike provider could pose as it.
  const url = `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Couldn't read ${url}: HTTP ${response.status}.`);
  const discovery = OidcDiscovery.parse(await response.json());
  if (discovery.issuer !== issuer) {
    throw new Error(`The discovery document names issuer ${discovery.issuer}, not ${issuer}. Use exactly the issuer it names.`);
  }

  const changes = executeSql(buildLinkSql(input, discovery, crypto.randomUUID()));
  if (changes !== 1) {
    throw new Error(
      `Nothing was linked. Either ${input.ownerEmail} isn't an admin of company ${input.orgId} ` +
        `(npm run auth:companies${remote ? ":remote" : ":local"} lists them), ` +
        `or another provider already claims ${input.domain}, or provider ID ${input.providerId} is taken.`,
    );
  }
  console.log(`Linked ${input.providerId} (${discovery.issuer}) to company ${input.orgId} for @${input.domain}.`);
  console.log("Staff who sign in through it join that company as members.");
}

function unlink(): void {
  const providerId = required("provider-id");
  const changes = executeSql(buildUnlinkSql(providerId));
  console.log(changes === 1 ? `Unlinked ${providerId}.` : `No provider named ${providerId}.`);
}

/**
 * Runs SQL against D1 through Wrangler. The SQL holds the client secret, so it
 * goes in a file only this user can read, deleted straight after, rather than
 * on a command line other processes can see.
 */
function executeSql(statement: string): number {
  const dir = mkdtempSync(join(tmpdir(), "sso-link-"));
  const file = join(dir, "statement.sql");
  try {
    writeFileSync(file, statement, { mode: 0o600 });
    // Wrangler's own entry point through this Node, so no shell is involved.
    const wrangler = join(process.cwd(), "node_modules", "wrangler", "bin", "wrangler.js");
    const run = spawnSync(
      process.execPath,
      [wrangler, "d1", "execute", DATABASE, remote ? "--remote" : "--local", "--file", file, "--json", "--yes"],
      { encoding: "utf8" },
    );
    if (run.status !== 0) throw new Error(`wrangler d1 execute failed:\n${run.stderr || run.stdout}`);
    // An unexpected shape counts as "nothing written": the caller then says so.
    const results = JSON.parse(run.stdout) as Array<{ meta?: { changes?: number } }>;
    return results.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function required(name: string): string {
  const value = option(name);
  if (!value) throw new Error(`Give --${name}.`);
  return value;
}
