// What a person sees when Cloudflare answers the sign-in page with its own 503. Runs the page's real script
// against a stand-in for the few browser things it uses. No database.
import { describe, expect, it } from "vitest";
import { renderPage } from "../src/auth/pages";

const BUSY = "Stockroom is busy right now. Please wait a minute and try again.";

describe.each(["/sign-in", "/accept-invitation"] as const)("%s on a 503", (path) => {
	it.each(["form:submit", "sign-up:click"])("says it is busy, keeps the email and allows another try (%s)", async (action) => {
		const script = /<script nonce="\w+">([\s\S]*)<\/script>/.exec(await renderPage(path).text())![1]!;
		type Element = { value: string; textContent: string; hidden: boolean; addEventListener: (type: string, run: (e: unknown) => unknown) => void };
		const elements: Record<string, Element> = {};
		const listeners: Record<string, (e: unknown) => unknown> = {};
		const byId = (id: string) =>
			(elements[id] ??= { value: "", textContent: "", hidden: false, addEventListener: (type, run) => void (listeners[`${id}:${type}`] = run) });
		let sent = 0;
		const busy = async (url: string) => {
			if (url.includes("sign-")) sent++;
			return new Response("<html><title>Error 1102</title></html>", { status: 503 });
		};
		new Function("document", "location", "fetch", script)({ getElementById: byId }, { search: "?id=inv_1", reload() {} }, busy);

		byId("name").value = "Sam";
		byId("email").value = "sam@example.com";
		const submit = async () => {
			byId("password").value = "typed-password";
			await listeners[action]!({ preventDefault() {} });
		};
		await submit();
		expect(byId("error").textContent).toBe(BUSY);
		expect(byId("email").value).toBe("sam@example.com");
		expect(byId("password").value).toBe("");
		await submit();
		expect(sent).toBeGreaterThanOrEqual(2);
	});
});
