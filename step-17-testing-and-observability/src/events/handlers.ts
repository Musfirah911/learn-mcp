import { type McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import * as z from "zod";
import { getCompanyPlaybook } from "../company/playbook";
import { errorCode, forTenant } from "../db/client";
import { MAX_TTL_MS, MIN_TTL_MS, type Profile } from "../state/event-state";
import { userState } from "../state/stub";
import { type TenantContext, requireTenant } from "../tenant/context";
import { rateLimitError, readRateLimitError } from "../tools/rate-limit";
import { EVENT_ERROR_CODES, EVENT_MESSAGES, type EventFailure, eventError } from "./messages";
import { EVENT_DEFINITIONS, EXTENSION_ID, type EventName, isEventName, parseArguments, toOccurrence } from "./schema";
import { ORDER_RETENTION_MS, eventsAfter, latestSeq } from "./store";
import { parseCallbackUrl, resolvesPublicly, secretBytes, verifyEndpoint } from "./webhook";
import { safeConsole } from "../observability";

/**
 * The Events extension's methods (io.modelcontextprotocol/events, Beta):
 * events/list, events/poll, events/subscribe and events/unsubscribe. The SDK
 * has no Events helper, so they are registered here with their own schemas, as
 * step 14 did for Tasks. events/stream answers with a long stream instead of
 * one reply, so it has its own file (stream.ts).
 *
 * The caller's company and user always come from the verified token. Nothing
 * here takes either as an argument, and a subscription ID is never accepted.
 */

/** How long an app should wait between polls. Each poll wakes Neon, so it isn't short. */
const NEXT_POLL_MS = 5 * 60_000;
const DEFAULT_POLL_EVENTS = 20;
const MAX_POLL_EVENTS = 50;
/** ChatGPT's docs (an earlier draft) number this one differently. */
const DRAFT_CALLBACK_ERROR = -32015;

const Cursor = z.string().max(100).nullish();
const MaxAge = z.number().int().min(0).nullish();
const EventRequest = { name: z.string().max(100), arguments: z.unknown().optional() };

const PollParams = z.looseObject({ ...EventRequest, cursor: Cursor, maxAgeMs: MaxAge, maxEvents: z.number().int().min(1).nullish() });
// The address and the secret come from the client and are stored, so each is bounded here, before anything
// reads it: the same 2048 characters parseCallbackUrl allows, and a secret of 24 to 64 bytes is at most
// about 90 characters once written down (webhook.ts), so 200 is far past any real one.
const CallbackUrl = z.string().max(2048, { error: "The address is too long: at most 2048 characters." });
const CallbackSecret = z.string().max(200, { error: "The secret is too long." });
const SubscribeParams = z.looseObject({
  ...EventRequest,
  cursor: Cursor,
  ttlMs: z.number().int().min(0).nullish(),
  delivery: z.looseObject({ mode: z.string().max(20).optional(), url: CallbackUrl, secret: CallbackSecret.optional() }),
});
const UnsubscribeParams = z.looseObject({ ...EventRequest, delivery: z.looseObject({ url: CallbackUrl }) });
export const StreamParams = z.looseObject({ ...EventRequest, cursor: Cursor, maxAgeMs: MaxAge, heartbeatMs: z.number().int().min(0).nullish() });

export function registerEventHandlers(server: McpServer, env: Env): void {
  // `extensions` is where the spec puts it. The top-level `events` key is what
  // ChatGPT's docs look for; the SDK passes it on although its types don't know it.
  server.server.registerCapabilities({ events: {}, extensions: { [EXTENSION_ID]: {} } } as Parameters<
    typeof server.server.registerCapabilities
  >[0]);

  server.server.setRequestHandler("events/list", { params: z.looseObject({}) }, async (_params, ctx) => {
    requireTenant(ctx);
    return { resultType: "complete", events: EVENT_DEFINITIONS };
  });

  server.server.setRequestHandler("events/poll", { params: PollParams }, async (params, ctx) => {
    const tenant = requireTenant(ctx);
    return handled("events/poll", tenant, EVENT_MESSAGES.cantLoad, async () => {
      const { name, args } = readEventRequest(params);
      // Each poll reads Neon, so it counts against the same read limit as the read tools (SECURITY.md R9).
      const limited = await readRateLimitError(env, tenant);
      if (limited) throw new ProtocolError(EVENT_ERROR_CODES.ResourceExhausted, limited.content[0]?.text ?? "");
      return poll(env, tenant, name, args, params);
    });
  });

  server.server.setRequestHandler("events/subscribe", { params: SubscribeParams }, async (params, ctx) => {
    const tenant = requireTenant(ctx);
    const profile: Profile = declaresEvents(ctx) ? "final" : "draft";
    return handled("events/subscribe", tenant, EVENT_MESSAGES.cantSubscribe, async () => {
      const { name, args } = readEventRequest(params);
      return subscribe(env, tenant, name, args, params, profile);
    });
  });

  server.server.setRequestHandler("events/unsubscribe", { params: UnsubscribeParams }, async (params, ctx) => {
    const tenant = requireTenant(ctx);
    return handled("events/unsubscribe", tenant, EVENT_MESSAGES.cantSubscribe, async () => {
      const { name, args } = readEventRequest(params);
      const url = URL.canParse(params.delivery.url) ? new URL(params.delivery.url).href : params.delivery.url;
      // Unknown subscriptions are acknowledged too: the result is the same, nothing is sent.
      await userState(tenant).unsubscribe(await subscriptionId(tenant, url, name, args));
      return {};
    });
  });
}

// ------------------------------------------------------------------- shared

const fail = (failure: EventFailure, data?: Record<string, unknown>): ProtocolError => {
  const { code, message } = eventError(failure);
  return new ProtocolError(code, message, data);
};

/** The event asked for and its checked arguments, or the plain error for an unknown event or filter. */
export function readEventRequest(params: { name: string; arguments?: unknown }): { name: EventName; args: Record<string, unknown> } {
  if (!isEventName(params.name)) throw fail(EVENT_MESSAGES.unknownEvent, { kind: "event" });
  const args = parseArguments(params.name, params.arguments);
  if (!args.success) throw fail(EVENT_MESSAGES.badFilter);
  return { name: params.name, args: args.data as Record<string, unknown> };
}

/** True when the app declared the final Events extension on this request. */
function declaresEvents(ctx: { mcpReq?: { envelope?: unknown } }): boolean {
  const Declared = z.looseObject({
    "io.modelcontextprotocol/clientCapabilities": z.looseObject({ extensions: z.record(z.string(), z.unknown()).optional() }).optional(),
  });
  const parsed = Declared.safeParse(ctx.mcpReq?.envelope ?? {});
  return parsed.success && parsed.data["io.modelcontextprotocol/clientCapabilities"]?.extensions?.[EXTENSION_ID] !== undefined;
}

/**
 * The subscription's ID: always the same for this person, address, event and
 * arguments, so subscribing again renews it. It is only a label for the
 * receiver; knowing it gives no access.
 */
async function subscriptionId(tenant: TenantContext, url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const sorted = Object.keys(args).sort().map((key) => [key, args[key]]);
  const key = new TextEncoder().encode(JSON.stringify([tenant.orgId, tenant.userId, url, name, sorted]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  return `sub_${Array.from(hash.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

// --------------------------------------------------------------------- poll

/**
 * A poll cursor is "p1.<seq>.<ms>": the last position seen and when. The time
 * is what tells us a cursor is older than the events we keep.
 */
async function poll(
  env: Env,
  tenant: TenantContext,
  name: EventName,
  args: Record<string, unknown>,
  params: { cursor?: string | null | undefined; maxAgeMs?: number | null | undefined; maxEvents?: number | null | undefined },
) {
  const now = Date.now();
  const limit = Math.min(params.maxEvents ?? DEFAULT_POLL_EVENTS, MAX_POLL_EVENTS);
  return forTenant(env, tenant, async (db) => {
    // Read before the events: one that commits in between is then returned now or next time, never skipped.
    const head = await latestSeq(db, tenant.orgId);
    const answer = (events: ReturnType<typeof toOccurrence>[], seq: number, at: number, truncated: boolean, hasMore: boolean) => ({
      resultType: "complete",
      events,
      cursor: `p1.${seq}.${at}`,
      truncated,
      hasMore,
      nextPollMs: NEXT_POLL_MS,
    });

    if (!params.cursor) return answer([], head, now, false, false);
    const match = /^p1\.(\d{1,15})\.(\d{1,15})$/.exec(params.cursor);
    // A cursor we can't place, such as one from a live stream: start from now, and say there may be a gap.
    if (!match) return answer([], head, now, true, false);

    const floor = now - Math.min(ORDER_RETENTION_MS, params.maxAgeMs ?? ORDER_RETENTION_MS);
    const found = await eventsAfter(db, tenant.orgId, {
      name,
      afterSeq: Number(match[1]),
      since: new Date(floor),
      minTotal: typeof args.min_total === "number" ? args.min_total : null,
      limit: limit + 1, // one more than asked, to know whether there are more
    });
    const events = found.slice(0, limit);
    const last = events.at(-1);
    const hasMore = found.length > limit;
    const truncated = Number(match[2]) < floor;
    return hasMore && last
      ? answer(events.map(toOccurrence), last.seq, Date.parse(last.timestamp), truncated, true)
      : answer(events.map(toOccurrence), Math.max(head, last?.seq ?? 0), now, truncated, false);
  });
}

// ---------------------------------------------------------------- subscribe

async function subscribe(
  env: Env,
  tenant: TenantContext,
  name: EventName,
  args: Record<string, unknown>,
  params: z.infer<typeof SubscribeParams>,
  profile: Profile,
) {
  const { delivery } = params;
  if (delivery.mode !== undefined && delivery.mode !== "webhook") throw fail(EVENT_MESSAGES.modeNotOffered, { feature: "delivery" });
  const url = parseCallbackUrl(delivery.url)?.href;
  if (!url) throw fail(EVENT_MESSAGES.badAddress);
  if (!delivery.secret || !secretBytes(delivery.secret)) throw fail(EVENT_MESSAGES.badSecret);

  const id = await subscriptionId(tenant, url, name, args);
  const state = userState(tenant);
  const before = await state.beforeSubscribe(id, url);
  if (!before.room) throw fail(EVENT_MESSAGES.tooManySubscriptions);

  if (!before.checked) {
    // Counted with this person's other changes, so nobody can use us to send a stream of challenges.
    const limited = await rateLimitError(env, tenant);
    if (limited) throw new ProtocolError(EVENT_ERROR_CODES.ResourceExhausted, limited.content[0]?.text ?? "");
    if ((await resolvesPublicly(new URL(url))) === "private") throw fail(EVENT_MESSAGES.badAddress);
    const verified = await verifyEndpoint({ url, secrets: [delivery.secret], subscriptionId: id });
    if (!verified.ok) {
      const { message } = eventError(EVENT_MESSAGES.challengeFailed);
      const code = profile === "final" ? EVENT_ERROR_CODES.CallbackEndpointError : DRAFT_CALLBACK_ERROR;
      throw new ProtocolError(code, message, { reason: verified.error });
    }
  }

  // No suggestion, or a request for no expiry, gets the longest we give: a day.
  const ttlMs = Math.min(Math.max(params.ttlMs ?? MAX_TTL_MS, MIN_TTL_MS), MAX_TTL_MS);
  const saved = await state.subscribe(
    { orgId: tenant.orgId, userId: tenant.userId },
    { id, name, args, url, secret: delivery.secret, profile, ttlMs },
  );
  if (!saved) throw fail(EVENT_MESSAGES.tooManySubscriptions);

  const notice = name === "sales.threshold_reached" && (await hasNoTarget(env, tenant)) ? EVENT_MESSAGES.noTargetSet : null;
  return {
    resultType: "complete",
    id,
    refreshBefore: new Date(saved.expiresAt).toISOString(),
    // Webhooks don't replay: what an address missed is in events/poll and list_recent_events.
    cursor: null,
    truncated: false,
    ...(saved.status ? { deliveryStatus: saved.status } : {}),
    ...(notice ? { _meta: { "stockroom/notice": notice } } : {}),
  };
}

/** Only for the friendly notice, so a failure here never fails the subscription. */
export async function hasNoTarget(env: Env, tenant: TenantContext): Promise<boolean> {
  try {
    return !(await getCompanyPlaybook(env, tenant))?.monthly_revenue_target;
  } catch {
    return false;
  }
}

/**
 * Runs one request, writes one log line (who and how it went, never the
 * address, the secret or an event) and turns anything unexpected into a plain
 * sentence, so no raw error reaches a person.
 */
export async function handled<T>(method: string, tenant: TenantContext, whenBroken: string, run: () => Promise<T>): Promise<T> {
  const started = Date.now();
  let outcome = "error";
  try {
    const result = await run();
    outcome = "ok";
    return result;
  } catch (error) {
    if (error instanceof ProtocolError) {
      outcome = `refused ${error.code}`;
      throw error;
    }
    safeConsole.error(JSON.stringify({ event: "event_request_failed", method, requestId: tenant.requestId, code: errorCode(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, whenBroken);
  } finally {
    const { orgId, userId, requestId } = tenant;
    safeConsole.log(JSON.stringify({ event: "event_request", method, orgId, userId, requestId, outcome, durationMs: Date.now() - started }));
  }
}
