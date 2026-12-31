// The release gate of plan.md section 6: npm run check:cross-tenant
//
// Needs only the staging address and the test users' logins: STAGING_TEST_USERS
// (CI) or .env.staging.users (your laptop). No database string, no Neon key.
// Run npm run prepare:cross-tenant once first. Safe to run again.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHECKS, check, readUsers } from "./cross-tenant.ts";

const STAGING = "https://learn-mcp-step-18-staging.mirealliora.workers.dev";

async function main(): Promise<void> {
	const url = (process.env.STAGING_URL ?? STAGING).replace(/\/+$/, "");
	if (url !== STAGING) throw new Error(`This check invites and removes test users, so it runs only against ${STAGING}. Nothing was done.`);
	const file = join(dirname(fileURLToPath(import.meta.url)), "..", ".env.staging.users");
	const logins = process.env.STAGING_TEST_USERS || (existsSync(file) ? readFileSync(file, "utf8") : "");
	if (!logins) throw new Error("There are no test users' logins: set STAGING_TEST_USERS, or run npm run prepare:cross-tenant.");
	const stats = { retries: 0 };
	try {
		await check(url, readUsers(logins), fetch, { stats });
	} catch (error) {
		console.error(`Sign-in retries: ${stats.retries}.`);
		throw error;
	}
	console.log(`Cross-tenant check passed: ${CHECKS} of ${CHECKS}, two shared companies, one enterprise company and a removed member. Sign-in retries: ${stats.retries}.`);
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : "The check failed.");
	process.exitCode = 1;
});
