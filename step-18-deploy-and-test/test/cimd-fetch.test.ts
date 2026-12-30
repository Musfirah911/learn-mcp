import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isAllowedMetadataHost, isFetchableUrl } from "../src/auth/cimd-fetch";

const DOC_URL = "https://claude.ai/oauth/mcp-client-metadata";

/** Makes the next outgoing fetch answer with `status`, and returns the spy. */
function stubFetch(status: number, headers: Record<string, string> = {}) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(status === 200 ? "{}" : null, { status, headers }));
}

afterEach(() => vi.restoreAllMocks());

describe("the CIMD fetcher refuses redirects", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status}`, async () => {
      stubFetch(status, { Location: "https://evil.example/steal" });
      await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(`${status} redirect`);
    });
  }

  it("asks fetch never to follow a redirect itself", async () => {
    const spy = stubFetch(200);
    await fetchClientMetadataResource(DOC_URL);
    expect(spy.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });
});

describe("the CIMD fetcher lets other answers through", () => {
  it("passes a 304 Not Modified to Better Auth, with the If-None-Match it sent", async () => {
    const spy = stubFetch(304, { ETag: '"v1"' });
    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "If-None-Match": '"v1"' } });
    expect(response.status).toBe(304);
    const sent = spy.mock.calls[0]?.[0] as Request;
    expect(sent.headers.get("If-None-Match")).toBe('"v1"');
  });

  it("passes a 200 through", async () => {
    stubFetch(200);
    expect((await fetchClientMetadataResource(DOC_URL)).status).toBe(200);
  });
});

describe("which URLs are fetched at all", () => {
  it.each([
    "http://claude.ai/x",
    "https://localhost/x",
    "https://localhost./x",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://intranet/x",
    "https://user:pw@claude.ai/x",
  ])("refuses %s", (url) => {
    expect(isFetchableUrl(new URL(url))).toBe(false);
  });

  it("allows only the trusted hosts and their subdomains, over https", () => {
    const allowed = "claude.ai,chatgpt.com";
    expect(isAllowedMetadataHost("https://claude.ai/m", allowed)).toBe(true);
    expect(isAllowedMetadataHost("https://app.chatgpt.com/m", allowed)).toBe(true);
    expect(isAllowedMetadataHost("https://evilclaude.ai/m", allowed)).toBe(false);
    expect(isAllowedMetadataHost("http://claude.ai/m", allowed)).toBe(false);
  });
});
