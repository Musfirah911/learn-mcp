import { type AuthInfo, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { readTextWithin } from "../limits";
import type { StreamMessage, StreamRequest } from "../state/event-state";
import { userState } from "../state/stub";
import { type TenantContext, requireTenant } from "../tenant/context";
import { StreamParams, handled, readEventRequest } from "./handlers";
import { EVENT_MESSAGES, eventError } from "./messages";

/**
 * events/stream: push delivery. The app keeps one request open per
 * subscription and gets each event the moment the queue consumer handles it.
 *
 *   consumer -> the subscriber's UserState -> WebSocket -> this Worker -> app
 *
 * Why the Worker holds the app's stream and not the Durable Object: an object
 * is billed for every second it is awake, and one always-open stream would use
 * about 83% of the free plan's daily allowance. The object's end of the
 * WebSocket hibernates, so it sleeps between events; waiting costs the Worker
 * no CPU time.
 *
 * Why Neon isn't touched: Neon's free compute sleeps after 5 idle minutes, and
 * a stream reconnects about that often. So the guard takes the company's
 * placement from KV for this method (resolve.ts), and missed events come from
 * UserState. Membership is still read from D1 on every connect.
 */

const METHOD = "events/stream";
/** A stream is closed after this long. The app reconnects with its cursor, which also re-checks who it is. */
const LIFE_MS = 5 * 60_000;
const HEARTBEAT_MS = 30_000;
const MIN_HEARTBEAT_MS = 15_000;
const MAX_HEARTBEAT_MS = 60_000;
const MAX_BODY = 64_000;
const HEADER_MISMATCH = -32020;
const SUBSCRIPTION_ID = "io.modelcontextprotocol/subscriptionId";

/** The one test for "this is a stream request", used both to route it and to pick the guard's cached placement. */
export const isStreamRequest = (request: Request): boolean => request.headers.get("mcp-method") === METHOD;

type RpcId = string | number;
/** For the tests, which can't wait five minutes. */
export type StreamTiming = { lifeMs: number; heartbeatMs?: number };

/** Serves one events/stream request that has passed the guard. */
export async function serveEventStream(request: Request, authInfo: AuthInfo, timing: StreamTiming = { lifeMs: LIFE_MS }): Promise<Response> {
  const tenant = requireTenant({ http: { authInfo } });
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });

  // Stops reading at the limit, so a huge body is never held in memory (SECURITY.md R7).
  const text = await readTextWithin(request, MAX_BODY);
  let body: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown } | null = null;
  try {
    if (text !== null) body = JSON.parse(text);
  } catch {
    // Handled below, with the other malformed requests.
  }
  // The request's ID is echoed in every message of the stream, so a very long one is refused.
  const id = (typeof body?.id === "string" && body.id.length <= 256) || typeof body?.id === "number" ? body.id : null;
  if (!body || body.jsonrpc !== "2.0" || id === null) return rpcError(id, ProtocolErrorCode.InvalidRequest, EVENT_MESSAGES.badRequest, 400);

  const params = StreamParams.safeParse(body.params);
  // The headers must say what the body says: the guard and the router trusted them.
  if (body.method !== METHOD || (params.success && request.headers.get("mcp-name") !== params.data.name)) {
    return rpcError(id, HEADER_MISMATCH, EVENT_MESSAGES.badRequest, 400);
  }
  if (!params.success) return rpcError(id, ProtocolErrorCode.InvalidParams, EVENT_MESSAGES.badFilter.message);

  try {
    return await handled(METHOD, tenant, EVENT_MESSAGES.cantLoad, async () => {
      const { name, args } = readEventRequest(params.data);
      const { cursor = null, maxAgeMs = null, heartbeatMs } = params.data;
      const socket = await connect(tenant, { name, args, cursor, maxAgeMs });
      const beat = timing.heartbeatMs ?? Math.min(Math.max(heartbeatMs ?? HEARTBEAT_MS, MIN_HEARTBEAT_MS), MAX_HEARTBEAT_MS);
      return new Response(relay(id, socket, beat, timing.lifeMs, request.signal), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    });
  } catch (error) {
    if (error instanceof ProtocolError) return rpcError(id, error.code, error.message, 200, error.data);
    throw error;
  }
}

/** The Worker's end of a socket to the caller's own UserState object. */
async function connect(tenant: TenantContext, want: StreamRequest): Promise<WebSocket> {
  const open = JSON.stringify({ owner: { orgId: tenant.orgId, userId: tenant.userId }, want });
  const response = await userState(tenant).fetch(`https://user-state/?${new URLSearchParams({ open })}`, {
    headers: { upgrade: "websocket" },
  });
  if (response.status === 429) {
    const { code, message } = eventError(EVENT_MESSAGES.tooManyStreams);
    throw new ProtocolError(code, message);
  }
  if (!response.webSocket) throw new Error("UserState answered without a socket.");
  return response.webSocket;
}

/** Turns the object's messages into the app's notifications, with a heartbeat, until the time is up. */
function relay(id: RpcId, socket: WebSocket, heartbeatMs: number, lifeMs: number, signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const _meta = { [SUBSCRIPTION_ID]: id };
  let stop: (sayGoodbye: boolean) => void = () => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {
      let cursor: string | null = null;
      let stopped = false;
      const send = (message: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`));
        } catch {
          stop(false); // the app has gone
        }
      };
      const notify = (name: string, params: Record<string, unknown>) =>
        send({ method: `notifications/events/${name}`, params: { ...params, _meta } });

      const heartbeat = setInterval(() => notify("heartbeat", { cursor }), heartbeatMs);
      const timeUp = setTimeout(() => stop(true), lifeMs);
      stop = (sayGoodbye) => {
        if (stopped) return;
        stopped = true;
        clearInterval(heartbeat);
        clearTimeout(timeUp);
        if (sayGoodbye) {
          send({ id, result: { resultType: "complete", _meta } });
          try {
            controller.close();
          } catch {
            // Already closed by the app.
          }
        }
        try {
          socket.close(1000);
        } catch {
          // Already closed by the object.
        }
      };

      socket.addEventListener("message", (event) => {
        const message = JSON.parse(String(event.data)) as StreamMessage;
        if (message.type === "terminated") {
          const { code, message: words } = eventError(EVENT_MESSAGES.noLongerMember);
          notify("terminated", { error: { code, message: words, data: { reason: "Access revoked" } } });
          stop(true);
          return;
        }
        cursor = message.cursor;
        if (message.type === "active") notify("active", { cursor, truncated: message.truncated, heartbeatMs });
        else notify("event", { ...message.event, cursor });
      });
      socket.addEventListener("close", () => stop(true));
      socket.addEventListener("error", () => stop(true));
      signal.addEventListener("abort", () => stop(false));
      socket.accept();
    },
    cancel() {
      stop(false);
    },
  });
}

function rpcError(id: RpcId | null, code: number, message: string, status = 200, data?: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } }, { status });
}
