// Sets up staging's data on Neon. Run it yourself: npm run setup:staging
//
// In the learn-mcp-tests project only, on the branch "staging" only: makes the
// branch and the databases if they are missing, migrates them (the demo company
// is the made-up data), sets the two roles' rights and passwords, and writes the
// Worker's secrets to .env.staging.secrets. Safe to run again: it keeps the
// secrets that file already has. It prints no password, key or connection string.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import pg from "pg";
import { applyMigrations } from "../db/migrate.ts";
import { AUTH_ROLE, grantSignInDatabase, lockBusinessDatabase } from "../db/staging-roles.ts";
import { type NeonTestConfig, neon, waitFor } from "../test/global/neon-branch.ts";

const PROJECT_NAME = "learn-mcp-tests";
const BRANCH = "staging";
const PARENT = "production"; // the test project's empty default branch
const DATABASES = { shared: "neondb", enterprise: "stockroom_enterprise_1", signIn: "stockroom_auth" };

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const path = (name: string) => join(root, name);
const readEnv = (name: string): Record<string, string | undefined> => (existsSync(path(name)) ? parseEnv(readFileSync(path(name), "utf8")) : {});
const writeEnv = (name: string, values: Record<string, string>) =>
	writeFileSync(path(name), Object.entries(values).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });

async function main(): Promise<void> {
	const { NEON_API_KEY: apiKey, NEON_PROJECT_ID: projectId } = readEnv(".env");
	if (!apiKey || !projectId) throw new Error("Put NEON_API_KEY and NEON_PROJECT_ID in .env (see .env.example).");
	const config: NeonTestConfig = { apiKey, projectId, parentBranch: PARENT };
	const at = `/projects/${projectId}`;

	const { project } = await neon<{ project: { name: string } }>(config, "GET", at);
	if (project.name !== PROJECT_NAME) throw new Error(`NEON_PROJECT_ID is the project "${project.name}". This script runs only on ${PROJECT_NAME}. Nothing was changed.`);

	type Branch = { id: string; name: string; default?: boolean; protected?: boolean };
	const { branches } = await neon<{ branches: Branch[] }>(config, "GET", `${at}/branches`);
	let branch = branches.find((b) => b.name === BRANCH);
	if (branch?.default || branch?.protected) throw new Error(`The branch "${BRANCH}" is the default or a protected branch, so it isn't a staging copy. Nothing was changed.`);
	if (!branch) {
		const parent = branches.find((b) => b.name === PARENT);
		if (!parent) throw new Error(`The project has no branch named "${PARENT}" to copy.`);
		const made = await neon<{ branch: Branch; operations: { id: string; status: string }[] }>(config, "POST", `${at}/branches`, {
			branch: { parent_id: parent.id, name: BRANCH },
			endpoints: [{ type: "read_write" }],
		});
		await waitFor(config, made.operations);
		branch = made.branch;
		console.log(`Created the branch "${BRANCH}".`);
	}

	const list = await neon<{ databases: { name: string; owner_name: string }[] }>(config, "GET", `${at}/branches/${branch.id}/databases`);
	const owner = list.databases[0]?.owner_name;
	if (!owner) throw new Error("The staging branch has no database to take the owner role from.");
	const owners = {} as Record<keyof typeof DATABASES, string>;
	for (const [key, name] of Object.entries(DATABASES) as [keyof typeof DATABASES, string][]) {
		if (!list.databases.some((d) => d.name === name)) {
			const made = await neon<{ operations: { id: string; status: string }[] }>(config, "POST", `${at}/branches/${branch.id}/databases`, { database: { name, owner_name: owner } });
			await waitFor(config, made.operations);
			console.log(`Created the database ${name}.`);
		}
		const query = new URLSearchParams({ branch_id: branch.id, database_name: name, role_name: owner, pooled: "true" });
		owners[key] = (await neon<{ uri: string }>(config, "GET", `${at}/connection_uri?${query}`)).uri;
		if (!new URL(owners[key]).hostname.includes("-pooler.")) throw new Error("Neon didn't return a -pooler host.");
	}

	// Keep what an earlier run made: a new BETTER_AUTH_SECRET would make the stored signing keys unreadable.
	const old = readEnv(".env.staging.secrets");
	const random = () => randomBytes(32).toString("base64url");
	const passwordOf = (name: string) => (old[name] ? new URL(old[name]).password : random());
	const as = (ownerUrl: string, user: string, password: string) => {
		const url = new URL(ownerUrl);
		url.username = user;
		url.password = password;
		return url.toString();
	};
	const connector = passwordOf("STAGING_DATABASE_URL");
	const signIn = passwordOf("AUTH_DATABASE_URL");
	// Written before the roles change, so a run that stops half way loses no password.
	writeEnv(".env.staging.secrets", {
		BETTER_AUTH_SECRET: old.BETTER_AUTH_SECRET || random(),
		REQUEST_STATE_SECRET: old.REQUEST_STATE_SECRET || random(),
		AUTH_DATABASE_URL: as(owners.signIn, AUTH_ROLE, signIn),
		STAGING_DATABASE_URL: as(owners.shared, "stockroom_connector", connector),
		STAGING_DATABASE_URL_ENTERPRISE_1: as(owners.enterprise, "stockroom_connector", connector),
	});
	// For scripts/cross-tenant-staging.ts, which onboards its test companies. Never a Worker secret.
	writeEnv(".env.staging.owner", { STAGING_OWNER_URL: owners.shared, STAGING_OWNER_URL_ENTERPRISE_1: owners.enterprise });

	const withOwner = async (url: string, work: (client: pg.Client) => Promise<void>) => {
		const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
		client.on("error", () => {});
		await client.connect();
		try {
			await work(client);
		} finally {
			await client.end().catch(() => {});
		}
	};
	for (const key of ["shared", "enterprise"] as const) {
		console.log(`Migrating ${DATABASES[key]}:`);
		await withOwner(owners[key], async (db) => {
			await applyMigrations(db, path("db/migrations"), (line) => console.log(`  ${line}`));
			await lockBusinessDatabase(db, DATABASES[key], connector);
		});
	}
	await withOwner(owners.signIn, async (db) => {
		const { rows } = await db.query<{ made: boolean }>(`SELECT to_regclass('public."user"') IS NOT NULL AS made`);
		if (!rows[0]?.made) await db.query(`BEGIN;\n${readFileSync(path("db/auth/0001_sign_in.sql"), "utf8")};\nCOMMIT;`);
		await grantSignInDatabase(db, DATABASES.signIn, signIn);
	});
	console.log("Staging is ready. The secrets are in .env.staging.secrets (git-ignored).");
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : "The setup failed.");
	process.exitCode = 1;
});
