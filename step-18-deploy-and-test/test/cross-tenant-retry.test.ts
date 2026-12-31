// The retry limit of the cross-tenant check, against a fake server. No database.
import { describe, expect, it } from "vitest";
import { type Fetch, KINDS, MAX_RETRIES, RETRY_WAIT_MS, SIGN_IN_GAP_MS, check } from "../scripts/cross-tenant";

const users = KINDS.map((kind, i) => ({ tag: `xt${i}`, kind, email: `xt${i}@example.com`, password: "not-a-real-password" }));
const token = `x.${btoa(JSON.stringify({ org_id: "org_1" }))}.x`;

/** Answers the OAuth flow, except where `status` says otherwise. Records every path and wait. */
function server(status: (path: string, seen: number) => number | undefined) {
	const paths: string[] = [];
	const waits: number[] = [];
	const stats = { retries: 0 };
	const fetcher: Fetch = async (url) => {
		const path = new URL(url).pathname;
		paths.push(path);
		const failed = status(path, paths.filter((p) => p === path).length);
		if (failed) return new Response("<html>error</html>", { status: failed });
		if (path.endsWith("/authorize")) return Response.json({ url: "/consent?x=1" });
		if (path.endsWith("/consent")) return Response.json({ url: "/callback?code=c" });
		if (path.endsWith("/token")) return Response.json({ access_token: token });
		return Response.json({ client_id: "c" });
	};
	const run = () => check("http://localhost", users, fetcher, { stats, wait: async (ms) => void waits.push(ms) });
	return { run, waits, stats, count: (end: string) => paths.filter((p) => p.endsWith(end)).length };
}

describe("sign-in retries", () => {
	it("stop after two, and the check fails", async () => {
		const s = server((path) => (path.endsWith("/sign-in/email") ? 503 : undefined));
		await expect(s.run()).rejects.toThrow(/sign-in failed with status 503 after 2 retries/);
		expect(s.count("/sign-in/email")).toBe(MAX_RETRIES + 1);
		expect(s.waits).toEqual([RETRY_WAIT_MS, RETRY_WAIT_MS]);
		expect(s.stats.retries).toBe(2);
	});

	it("are counted when one then works, and sign-ins are spaced out", async () => {
		const s = server((path, seen) => (path.endsWith("/sign-in/email") && seen === 1 ? 503 : path === "/mcp" ? 503 : undefined));
		await expect(s.run()).rejects.toThrow(/open_order_form failed with status 503/);
		expect(s.stats.retries).toBe(1);
		expect(s.waits).toEqual([RETRY_WAIT_MS, SIGN_IN_GAP_MS, SIGN_IN_GAP_MS]);
		// The isolation check itself was asked once.
		expect(s.count("/mcp")).toBe(1);
	});

	it.each([401, 429, 500])("never happen for a %i", async (code) => {
		const s = server((path) => (path.endsWith("/sign-in/email") ? code : undefined));
		await expect(s.run()).rejects.toThrow(`sign-in failed with status ${code}`);
		expect(s.count("/sign-in/email")).toBe(1);
	});

	it("never happen for another step", async () => {
		const s = server((path) => (path.endsWith("/register") ? 503 : undefined));
		await expect(s.run()).rejects.toThrow(/client registration failed with status 503/);
		expect(s.count("/register")).toBe(1);
	});
});
