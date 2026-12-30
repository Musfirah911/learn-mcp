// Run on your laptop after staging is deployed: npm run prepare:cross-tenant
//
// Creates or resets the made-up users and three companies the cross-tenant check
// uses. Needs the files npm run setup:staging wrote: the owner strings
// (.env.staging.owner) and the sign-in string (.env.staging.secrets). The users'
// logins are kept in .env.staging.users (git-ignored). Prints no secret.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { KINDS, type User, prepare, readUsers } from "./cross-tenant.ts";

const STAGING = "https://learn-mcp-step-18-staging.mirealliora.workers.dev";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The same users every run. */
function users(): User[] {
	const file = join(root, ".env.staging.users");
	if (existsSync(file)) return readUsers(readFileSync(file, "utf8"));
	const made = KINDS.map((kind, i) => {
		const tag = `xt${i + 1}-${randomBytes(4).toString("hex")}`;
		return { tag, kind, email: `${tag}@example.com`, password: randomBytes(24).toString("base64url") };
	});
	// One line, so it pastes into one GitHub secret.
	writeFileSync(file, JSON.stringify(made), { mode: 0o600 });
	return made;
}

async function main(): Promise<void> {
	const read = (name: string) => (existsSync(join(root, name)) ? parseEnv(readFileSync(join(root, name), "utf8")) : {});
	const owner = read(".env.staging.owner");
	const signIn = read(".env.staging.secrets").AUTH_DATABASE_URL;
	const shared = owner.STAGING_OWNER_URL;
	const enterprise = owner.STAGING_OWNER_URL_ENTERPRISE_1;
	if (!signIn || !shared || !enterprise) throw new Error("Run npm run setup:staging first: a staging connection string is missing.");
	await prepare(STAGING, users(), { signIn, shared, enterprise });
	console.log("The test users and three companies are ready. Their logins are in .env.staging.users (git-ignored).");
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : "The preparation failed.");
	process.exitCode = 1;
});
