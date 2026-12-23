/**
 * Size limits for request bodies, applied before anything is parsed.
 *
 * The platform accepts bodies far larger than any real MCP request here (the
 * biggest is a 64 KB CSV), and parsing a huge body costs CPU and memory that
 * every company shares. These helpers stop reading at the limit instead of
 * reading everything and checking afterwards.
 */

/** The most a POST to /mcp may carry. The largest real call is a 64,000-byte CSV, which is under 130 KB once JSON has escaped it. */
export const MAX_MCP_BODY_BYTES = 256_000;

export const TOO_LARGE_MESSAGE =
  "That request was far larger than this server accepts, so it was not read. Nothing was changed. Send less at a time and try again.";

/**
 * The body as text, or null when it is longer than `maxBytes`. Stops reading as soon as the limit is passed.
 * A declared Content-Length over the limit is refused without reading a byte.
 */
export async function readTextWithin(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    read += value.byteLength;
    if (read > maxBytes) {
      await reader.cancel();
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * The request to hand on, or null when its body is over the limit. A request that declares its size within
 * the limit is passed on untouched (the runtime won't deliver more than it declared). One with no declared
 * size (chunked) is read up to the limit and rebuilt from what was read.
 */
export async function withinLimit<R extends Request>(request: R, maxBytes: number): Promise<R | null> {
  if (request.method === "GET" || request.method === "HEAD" || !request.body) return request;
  const declared = request.headers.get("content-length");
  if (declared !== null) return Number(declared) > maxBytes ? null : request;
  const text = await readTextWithin(request, maxBytes);
  // The copy keeps the method, headers and URL; only the `cf` details of an incoming request are typed away, and
  // nothing downstream reads them.
  return text === null ? null : (new Request(request, { body: text }) as R);
}

/** The reply for a request that was too large: HTTP 413 with a JSON-RPC error, so an MCP client can read it. */
export function tooLargeResponse(): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: TOO_LARGE_MESSAGE } }, { status: 413 });
}
