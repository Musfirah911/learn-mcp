// Both halves of the cross-tenant release gate (scripts/cross-tenant.ts), against this Worker in staging's mode.
import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { CHECKS, type Fetch, KINDS, check, prepare } from "../scripts/cross-tenant";

const URL_ = "http://localhost";
const mutable = env as unknown as Record<string, unknown>;
// Calling the Worker directly adds no Host header, which /mcp requires.
const local: Fetch = (url, { signal: _signal, ...init }) => {
	const headers = new Headers(init.headers);
	headers.set("Host", "localhost");
	return exports.default!.fetch(new Request(url, { ...init, headers }));
};

const users = KINDS.map((kind, i) => ({ tag: `xt${i + 1}-${Date.now()}`, kind, email: `xt${i + 1}-${Date.now()}@example.com`, password: "test-password-123" }));

// The real gaps between sign-ins are for the Free plan; the local Worker doesn't need them.
const noWait = { wait: async () => {} };

describe("the cross-tenant gate", () => {
	const saved = mutable.SIGN_IN_STORE;
	beforeAll(() => {
		mutable.SIGN_IN_STORE = "postgres";
		mutable.AUTH_DATABASE_URL = inject("signInDatabaseUrl");
		mutable.STAGING_DATABASE_URL = inject("connectorDatabaseUrl");
		mutable.STAGING_DATABASE_URL_ENTERPRISE_1 = inject("enterpriseConnectorDatabaseUrl");
	});
	afterAll(() => void (mutable.SIGN_IN_STORE = saved));

	const databases = () => ({ signIn: inject("signInDatabaseUrl"), shared: inject("ownerDatabaseUrl"), enterprise: inject("enterpriseOwnerDatabaseUrl") });

	it("prepares, passes every check, and can run again", { timeout: 600_000 }, async () => {
		await prepare(URL_, users, databases(), local);
		expect(await check(URL_, users, local, noWait)).toBe(CHECKS);
		await prepare(URL_, users, databases(), local);
		expect(await check(URL_, users, local, noWait)).toBe(CHECKS);
	});

	it("fails on a sign-in error", { timeout: 300_000 }, async () => {
		const wrong = users.map((u, i) => (i === 2 ? { ...u, password: "not-the-password" } : u));
		await expect(check(URL_, wrong, local, noWait)).rejects.toThrow(/sign-in failed/);
	});

	it("fails on a leak", { timeout: 300_000 }, async () => {
		// The second company's answer also names the first: what the check must notice.
		const leaking: Fetch = async (url, init) => {
			const response = await local(url, init);
			if (!url.endsWith("/mcp")) return response;
			const text = await response.text();
			return new Response(text.replaceAll(users[1]!.tag, `${users[1]!.tag} ${users[0]!.tag}`), { status: response.status, headers: response.headers });
		};
		await expect(check(URL_, users, leaking, noWait)).rejects.toThrow(/LEAK/);
	});
});
