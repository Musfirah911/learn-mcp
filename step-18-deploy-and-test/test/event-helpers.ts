import { vi } from "vitest";

/** Shared by the events tests: a signing secret and a pretend internet. */

export const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

export type Post = { url: string; headers: Headers; body: string; redirect: string | undefined };

/**
 * Replaces fetch: name lookups answer from `dns` (a public address unless told
 * otherwise) and every POST is kept in `posts`. By default an address answers
 * the challenge correctly and says 200 to everything else.
 */
export function fakeInternet({ dns = {}, reply }: { dns?: Record<string, string[]>; reply?: (post: Post) => Response }) {
  const posts: Post[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "cloudflare-dns.com") {
      const ips = dns[url.searchParams.get("name")!] ?? ["93.184.216.34"];
      const v6 = url.searchParams.get("type") === "AAAA";
      return Response.json({
        Status: 0,
        Answer: ips.filter((ip) => ip.includes(":") === v6).map((data) => ({ type: v6 ? 28 : 1, data })),
      });
    }
    const post: Post = { url: url.href, headers: new Headers(init?.headers), body: String(init?.body), redirect: init?.redirect };
    posts.push(post);
    if (reply) return reply(post);
    const body = JSON.parse(post.body) as { type?: string; challenge?: string };
    return body.type === "verification" ? Response.json({ challenge: body.challenge }) : new Response("ok");
  });

  /** The check a receiver makes, written apart from the code under test: any of the signatures may match. */
  const verify = async (post: Post, secret: string): Promise<boolean> => {
    const raw = Uint8Array.from(atob(secret.slice("whsec_".length)), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const signed = new TextEncoder().encode(`${post.headers.get("webhook-id")}.${post.headers.get("webhook-timestamp")}.${post.body}`);
    for (const part of post.headers.get("webhook-signature")!.split(" ")) {
      const mac = Uint8Array.from(atob(part.slice("v1,".length)), (c) => c.charCodeAt(0));
      if (await crypto.subtle.verify("HMAC", key, mac, signed)) return true;
    }
    return false;
  };
  /** The posts that carried an event, not a challenge or an ending. */
  const events = () => posts.map((p) => JSON.parse(p.body)).filter((b) => b.eventId !== undefined) as { eventId: string; name: string; data: Record<string, unknown> }[];
  return { posts, verify, events };
}
