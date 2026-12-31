// The cross-tenant release gate (plan.md section 6), in two halves.
//
//   prepare  on your laptop, with owner connection strings: creates or resets
//            four made-up users and three companies (two shared, one enterprise).
//   check    anywhere, with only the address and the users' logins: fails if
//            anyone sees another company, doesn't see their own (an empty answer
//            proves nothing), a removed member gets in, or any step errors.
//
// The entry points are cross-tenant-prepare.ts and cross-tenant-staging.ts.
// test/cross-tenant-script.test.ts runs both halves against the local Worker.
import { hashPassword } from "better-auth/crypto";
import pg from "pg";

export type Kind = "shared" | "enterprise" | "guest";
/** The guest has a company of their own and is invited into the first one, then removed, on every check. */
export type User = { tag: string; email: string; password: string; kind: Kind };
export const KINDS: Kind[] = ["shared", "shared", "enterprise", "guest"];
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Databases = { signIn: string; shared: string; enterprise: string };

const PROTOCOL = "2026-07-28";

// On the Free plan Cloudflare can cut a sign-in off (exceededCpu, a 503), so sign-ins are spaced out
// and only they are tried again, only on a 503. Nothing else is ever retried (plan.md, known risks).
export const SIGN_IN_GAP_MS = 15_000;
export const RETRY_WAIT_MS = 30_000;
export const MAX_RETRIES = 2;
export type Options = { wait?: (ms: number) => Promise<unknown>; stats?: { retries: number } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function readUsers(text: string): User[] {
	const users = JSON.parse(text) as User[];
	const complete = Array.isArray(users) && users.length === KINDS.length &&
		users.every((u, i) => u.kind === KINDS[i] && u.tag && u.email && u.password);
	if (!complete) throw new Error("The test users' logins are incomplete. Run npm run prepare:cross-tenant again and copy the whole file.");
	return users;
}

/** A browser and an app talking to one server. Errors name the step and status only. */
function client(url: string, fetcher: Fetch, { wait = sleep, stats = { retries: 0 } }: Options = {}) {
	async function call(step: string, path: string, init: RequestInit, allow: number[] = [200, 201]): Promise<Response> {
		const response = await fetcher(`${url}${path}`, { redirect: "manual", signal: AbortSignal.timeout(60_000), ...init });
		if (allow.includes(response.status)) return response;
		throw new Error(`${step} failed with status ${response.status}`);
	}
	const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json", Origin: url, ...headers },
		body: JSON.stringify(body),
	});
	const cookieOf = (response: Response) => response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

	const signUp = (user: User) => call("sign-up", "/api/auth/sign-up/email", json({ name: user.tag, email: user.email, password: user.password }));

	let signedIn = false;
	/** Signs in and returns the session cookie. */
	async function signIn(step: string, user: User): Promise<string> {
		if (signedIn) await wait(SIGN_IN_GAP_MS);
		signedIn = true;
		for (let retry = 0; ; ) {
			const response = await call(step, "/api/auth/sign-in/email", json({ email: user.email, password: user.password }), [200, 201, 503]);
			if (response.status !== 503) return cookieOf(response);
			if (retry === MAX_RETRIES) throw new Error(`${step} failed with status 503 after ${MAX_RETRIES} retries`);
			retry++;
			stats.retries++;
			console.log(`${step} got a 503: retry ${retry} of ${MAX_RETRIES} in ${RETRY_WAIT_MS / 1000} seconds.`);
			await wait(RETRY_WAIT_MS);
		}
	}

	/** The same OAuth flow Claude uses (test/oauth.ts). `company` picks one when the user has more than one. */
	async function connect(user: User, company?: string): Promise<{ cookie: string; token: string; orgId: string }> {
		const cookie = await signIn("sign-in", user);
		const redirect = `${url}/callback`;
		const registration = await call("client registration", "/api/auth/oauth2/register", json({
			client_name: "cross-tenant-check", redirect_uris: [redirect], token_endpoint_auth_method: "none",
			grant_types: ["authorization_code"], response_types: ["code"],
		}));
		const { client_id } = (await registration.json()) as { client_id: string };
		const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
		const verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
		const challenge = base64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
		const query = new URLSearchParams({
			response_type: "code", client_id, redirect_uri: redirect, state: "check", resource: `${url}/mcp`,
			scope: "openid sales:read company:admin", code_challenge: challenge, code_challenge_method: "S256",
		});
		// Node's fetch sends Sec-Fetch-Mode, and Better Auth then answers with the address in JSON instead of a redirect.
		const nextPage = async (response: Response) =>
			new URL(response.headers.get("Location") ?? ((await response.json()) as { url?: string }).url ?? "", url);
		let page = await nextPage(await call("authorize", `/api/auth/oauth2/authorize?${query}`, { headers: { Cookie: cookie } }, [200, 302]));
		if (page.pathname === "/select-company") {
			if (!company) throw new Error(`${user.tag} was asked to choose a company, so is in more than one`);
			await call("choose company", "/api/auth/organization/set-active", json({ organizationId: company }, { Cookie: cookie }));
			page = await nextPage(await call("continue", "/api/auth/oauth2/continue", json({ postLogin: true, oauth_query: page.search.slice(1) }, { Cookie: cookie })));
		}
		if (page.pathname !== "/consent") throw new Error(`authorize led to ${page.pathname}, not to consent`);
		const approved = await call("consent", "/api/auth/oauth2/consent", json({ accept: true, oauth_query: page.search.slice(1) }, { Cookie: cookie }));
		const code = new URL(((await approved.json()) as { url: string }).url, url).searchParams.get("code");
		if (!code) throw new Error("consent gave no code");
		const answer = await call("token", "/api/auth/oauth2/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id, code_verifier: verifier, resource: `${url}/mcp` }).toString(),
		});
		const token = ((await answer.json()) as { access_token: string }).access_token;
		const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as { org_id?: string };
		if (!claims.org_id || (company && claims.org_id !== company)) throw new Error(`${user.tag} got a token for the wrong company`);
		return { cookie, token, orgId: claims.org_id };
	}

	const rpc = (token: string, name: string, extra: Record<string, unknown>, allow?: number[]) =>
		call(name, "/mcp", json(
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {}, ...extra, _meta: {
				"io.modelcontextprotocol/protocolVersion": PROTOCOL,
				"io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
				"io.modelcontextprotocol/clientInfo": { name: "cross-tenant-check", version: "0" },
			} } },
			{ Authorization: `Bearer ${token}`, Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL, "Mcp-Method": "tools/call", "Mcp-Name": name },
		), allow);

	type Result = { isError?: boolean; resultType?: string; requestState?: string; content?: { text?: string }[]; structuredContent?: Record<string, unknown> };
	async function result(response: Response, name: string): Promise<Result> {
		const text = await response.text();
		const data = text.startsWith("{") ? text : (text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5) ?? "{}");
		const body = JSON.parse(data) as { result?: Result };
		if (!body.result) throw new Error(`${name} answered with an error`);
		return body.result;
	}

	/** A read tool's whole answer, in lower case. */
	async function read(token: string, name: string): Promise<string> {
		const answer = await result(await rpc(token, name, {}), name);
		if (answer.isError) throw new Error(`${name} answered with an error`);
		return JSON.stringify(answer).toLowerCase();
	}

	/** A tool that asks for confirmation: types its word, as the person would. */
	async function confirmed(token: string, name: string, args: Record<string, unknown>, word: string): Promise<Result> {
		const asked = await result(await rpc(token, name, { arguments: args }), name);
		if (asked.resultType !== "input_required") return asked;
		return result(await rpc(token, name, {
			arguments: args, requestState: asked.requestState,
			inputResponses: { confirm: { action: "accept", content: { confirm_word: word } } },
		}), name);
	}

	return { call, json, signUp, signIn, connect, rpc, read, confirmed };
}

/** Creates or resets the users, their companies and one marker row each. Safe to run again. */
export async function prepare(url: string, users: User[], databases: Databases, fetcher: Fetch = fetch): Promise<void> {
	const app = client(url, fetcher);
	const open = async <T>(connectionString: string, work: (db: pg.Client) => Promise<T>): Promise<T> => {
		const db = new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 });
		db.on("error", () => {});
		await db.connect();
		try {
			return await work(db);
		} finally {
			await db.end().catch(() => {});
		}
	};
	const forCompany = (connectionString: string, orgId: string, statements: [string, unknown[]][]) =>
		open(connectionString, async (db) => {
			await db.query("BEGIN");
			await db.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);
			for (const [sql, values] of statements) await db.query(sql, values);
			await db.query("COMMIT");
		});

	const found = (user: User) =>
		open(databases.signIn, async (db) => (await db.query<{ id: string }>(`SELECT "id" FROM "user" WHERE "email" = $1`, [user.email])).rows[0]?.id);
	const orgs: string[] = [];
	for (const user of users) {
		if (!(await found(user))) await app.signUp(user);
		const id = await found(user);
		if (!id) throw new Error(`${user.tag} was not saved in the sign-in database. Is the address the right server?`);
		const password = await hashPassword(user.password);
		const orgId = await open(databases.signIn, async (db) => {
			// Verified, because only a verified address can accept the invitation the check sends the guest.
			await db.query(`UPDATE "user" SET "emailVerified" = true WHERE "id" = $1`, [id]);
			await db.query(`UPDATE "account" SET "password" = $1, "updatedAt" = now() WHERE "userId" = $2 AND "providerId" = 'credential'`, [password, id]);
			if (user.kind === "guest") {
				// What a check that stopped half way may have left behind.
				await db.query(`DELETE FROM "member" WHERE "userId" = $1 AND "organizationId" = ANY($2)`, [id, orgs]);
				await db.query(`UPDATE "invitation" SET "status" = 'canceled' WHERE "email" = $1 AND "status" = 'pending'`, [user.email]);
			}
			return (await db.query<{ organizationId: string }>(`SELECT "organizationId" FROM "member" WHERE "userId" = $1 ORDER BY "createdAt" LIMIT 1`, [id])).rows[0]?.organizationId;
		});
		if (user.kind === "guest") continue;
		if (!orgId) throw new Error(`${user.tag} has no company`);
		orgs.push(orgId);

		// What an operator does at onboarding (scripts/tenants.ts), plus one row only this company has.
		const enterprise = user.kind === "enterprise";
		await forCompany(databases.shared, orgId, [[
			`INSERT INTO public.tenants (org_id, tier, db_binding) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO NOTHING`,
			[orgId, user.kind, enterprise ? "HYPERDRIVE_ENTERPRISE_1" : null],
		]]);
		await forCompany(enterprise ? databases.enterprise : databases.shared, orgId, [
			[`INSERT INTO public.company_settings (org_id) VALUES ($1) ON CONFLICT (org_id) DO NOTHING`, [orgId]],
			[`INSERT INTO public.customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Lahore') ON CONFLICT (org_id, email) DO NOTHING`,
				[orgId, `${user.tag} Traders`, `buyer@${user.tag}.example`]],
		]);
	}
}

export const CHECKS = 12;

/** Returns how many checks passed; throws on a leak, a missing answer or any error. */
export async function check(url: string, users: User[], fetcher: Fetch = fetch, options: Options = {}): Promise<number> {
	const app = client(url, fetcher, options);
	const companies = users.filter((u) => u.kind !== "guest");
	const guest = users.find((u) => u.kind === "guest");
	if (companies.length !== 3 || !guest) throw new Error("The check needs three companies and a guest.");

	let checks = 0;
	const failures: string[] = [];
	const look = async (token: string, who: User, own: User, tools: string[]) => {
		for (const name of tools) {
			const answer = await app.read(token, name);
			checks++;
			if (!answer.includes(own.tag)) failures.push(`${name} as ${who.tag}: the data of ${own.tag} is missing`);
			for (const other of companies) if (other !== own && answer.includes(other.tag)) failures.push(`${name} as ${who.tag}: LEAK of ${other.tag}`);
		}
	};
	const sessions = [];
	for (const user of companies) sessions.push(await app.connect(user));
	for (const [i, user] of companies.entries()) {
		await look(sessions[i]!.token, user, user, ["open_order_form", "list_company_members", "list_my_companies"]);
	}

	// A removed member: invite the guest, let them in, see that they are in, remove them, try the same token again.
	const host = companies[0]!;
	const admin = sessions[0]!;
	const invited = await app.confirmed(admin.token, "invite_member", { email: guest.email }, "INVITE");
	const link = invited.structuredContent?.accept_url;
	// "Already a member" is left over from a run that stopped half way; the removal below clears it.
	if (typeof link === "string") {
		const cookie = await app.signIn("guest sign-in", guest);
		await app.call("accept invitation", "/api/auth/organization/accept-invitation", app.json({ invitationId: new URL(link).searchParams.get("id") }, { Cookie: cookie }));
	} else if (!invited.content?.[0]?.text?.includes("already a member")) {
		throw new Error("invite_member made no invitation");
	}
	const inside = await app.connect(guest, admin.orgId);
	await look(inside.token, guest, host, ["open_order_form", "list_my_companies"]);
	const removed = await app.confirmed(admin.token, "remove_member", { email: guest.email }, "REMOVE");
	if (removed.isError || !removed.structuredContent) throw new Error("remove_member did not remove the guest");
	const after = await app.rpc(inside.token, "open_order_form", {}, [200, 401, 403]);
	checks++;
	if (after.status === 200) failures.push(`open_order_form as ${guest.tag}: a REMOVED member still gets in to ${host.tag}`);

	if (failures.length > 0 || checks !== CHECKS) throw new Error(`Cross-tenant check FAILED (${checks} of ${CHECKS} checks ran):\n${failures.join("\n")}`);
	return checks;
}
