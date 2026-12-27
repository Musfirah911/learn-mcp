import { exports } from "cloudflare:workers";

// The approval page (src/confirm/page.ts), used the way a person's browser uses it: with the session cookie,
// never with the app's token. An app that can't show a form gets a link to this page instead.

export const ORIGIN = "http://localhost";

/** The link in a tool's reply, or null. */
export const approvalLink = (text: string): string | null => /http:\/\/localhost\/approve\?id=[0-9a-f-]{36}/.exec(text)?.[0] ?? null;

export const openPage = (link: string, cookie?: string): Promise<Response> =>
  exports.default!.fetch(new Request(link, { headers: cookie ? { Cookie: cookie } : {} }));

/** Presses a button on the page. `headers` replaces what the browser would send, for the attacks. */
export function press(link: string, decision: string, cookie?: string, headers: Record<string, string> = { Origin: ORIGIN }): Promise<Response> {
  return exports.default!.fetch(
    new Request(`${ORIGIN}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: new URLSearchParams({ id: new URL(link).searchParams.get("id") ?? "", decision }).toString(),
    }),
  );
}
