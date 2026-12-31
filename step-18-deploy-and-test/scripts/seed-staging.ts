// Onboards a made-up user's own company on staging (its catalog row, shared tier) and loads the sample sales into it.
//   node scripts/seed-staging.ts [--check]                 the guest test user
//   node scripts/seed-staging.ts --email name@example.com  another made-up user, who has signed up on staging
//
// Refuses unless both connection strings point at the branch "staging" of the learn-mcp-tests project, as Neon
// itself reports it. --check does everything but the copy. Running it twice changes nothing. Prints no secret.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import pg from "pg";
import { copyDemoCompany } from "../db/seed.ts";
import { type NeonTestConfig, neon } from "../test/global/neon-branch.ts";
import { readUsers } from "./cross-tenant.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (name: string) => readFileSync(join(root, name), "utf8");

async function withClient<T>(connectionString: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
	const db = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
	db.on("error", () => {});
	await db.connect();
	try {
		return await work(db);
	} finally {
		await db.end().catch(() => {});
	}
}

async function main(): Promise<void> {
	const { NEON_API_KEY: apiKey, NEON_PROJECT_ID: projectId } = parseEnv(read(".env"));
	const business = parseEnv(read(".env.staging.owner")).STAGING_OWNER_URL;
	const signIn = parseEnv(read(".env.staging.secrets")).AUTH_DATABASE_URL;
	if (!apiKey || !projectId || !business || !signIn) throw new Error("A setting is missing. Run npm run setup:staging first.");

	const config: NeonTestConfig = { apiKey, projectId, parentBranch: "production" };
	const at = `/projects/${projectId}`;
	const { project } = await neon<{ project: { name: string } }>(config, "GET", at);
	if (project.name !== "learn-mcp-tests") throw new Error("Refused: NEON_PROJECT_ID is not the learn-mcp-tests project.");
	const { branches } = await neon<{ branches: { id: string; name: string; default?: boolean; protected?: boolean }[] }>(config, "GET", `${at}/branches`);
	const branch = branches.find((b) => b.name === "staging");
	if (!branch || branch.default || branch.protected) throw new Error("Refused: there is no unprotected, non-default branch named staging.");
	const { endpoints } = await neon<{ endpoints: { host: string }[] }>(config, "GET", `${at}/branches/${branch.id}/endpoints`);
	const hosts = new Set(endpoints.map((e) => e.host));
	for (const [url, database] of [[business, "neondb"], [signIn, "stockroom_auth"]] as const) {
		const target = new URL(url);
		// A host given as a query parameter would override the one that was checked.
		if (target.searchParams.has("host") || !hosts.has(target.hostname.replace("-pooler.", ".")) || target.pathname !== `/${database}`) {
			throw new Error(`Refused: the connection string for ${database} is not on the staging branch.`);
		}
	}

	const flag = process.argv.indexOf("--email");
	const email = flag >= 0 ? (process.argv[flag + 1] ?? "").toLowerCase() : readUsers(read(".env.staging.users")).find((u) => u.kind === "guest")!.email;
	if (!email.endsWith("@example.com")) throw new Error("Refused: only a made-up @example.com user.");
	// The user's own company (the slug src/auth/auth.ts gives it), never one they were invited into.
	const orgId = await withClient(signIn, async (db) =>
		(await db.query<{ id: string }>(
			`SELECT o."id" FROM "organization" o JOIN "user" u ON o."slug" = 'personal-' || lower(u."id") WHERE u."email" = $1`,
			[email],
		)).rows[0]?.id);
	if (!orgId) throw new Error("That user has no company of their own on staging. Sign up there first (the guest: npm run prepare:cross-tenant).");
	if (process.argv.includes("--check")) return console.log("Check passed: both databases are on the staging branch and the user has a company. Nothing was changed.");

	await withClient(business, async (db) => {
		// The Worker refuses a company with no catalog row. Running this again changes nothing.
		await db.query("BEGIN");
		await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
		await db.query(`INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, 'shared', NULL) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
		await db.query(`INSERT INTO public.company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]);
		await db.query("COMMIT");
		const result = await copyDemoCompany(db, orgId);
		console.log("The company is onboarded.");
		console.log(result.copied ? `Copied into it: ${JSON.stringify(result.counts)}` : result.reason);
	});
}

main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : "The seeding failed.");
	process.exitCode = 1;
});
