/**
 * Everything a person can be told about events, in one place.
 *
 * Each message says what happened, whether anything was lost, and what to do
 * next, in plain words: no tool names for the user to learn, no database or
 * protocol terms, no raw error text (an error's message can quote a company's
 * rows). Details for us go in the log line, never here.
 *
 * Protocol errors keep the Events spec's error code, so an app can still act on
 * the kind of failure, with the sentence below as the message a person reads.
 */

/** The Events extension's error codes (final spec). ChatGPT's older draft numbered CallbackEndpointError differently. */
export const EVENT_ERROR_CODES = {
  InvalidParams: -32602,
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
  CallbackEndpointError: -32027,
} as const;

export type EventErrorKind = keyof typeof EVENT_ERROR_CODES;

/** The text of a failure and the kind it belongs to. */
export type EventFailure = { kind: EventErrorKind; message: string };

/** The most subscriptions one person may have, and open streams at the same time. */
export const MAX_SUBSCRIPTIONS = 10;
export const MAX_OPEN_STREAMS = 5;

export const EVENT_MESSAGES = {
  noEvents: "Nothing new in the last 7 days. New orders and reached sales targets will show up here.",

  cantLoad: "We couldn't load your recent updates just now. Your orders are safe. Please try again in a moment.",

  cantSubscribe: "We couldn't change your updates just now because of a problem on our side. Nothing was changed. Please try again in a moment.",

  // A request the app put together wrongly. Nothing the person did.
  badRequest: "The app's request didn't reach us in one piece, so nothing was started. Try again, or reconnect the app.",

  unknownEvent: {
    kind: "NotFound",
    message: "We don't send updates for that. You can follow new orders or your monthly sales target.",
  },

  // An address that is not https, not public, has a login in it, or sends us somewhere else.
  badAddress: {
    kind: "InvalidParams",
    message: "We can't send updates to that address. It needs to be a public web address that starts with https://.",
  },

  // The address answered, but not with the confirmation, or didn't answer at all.
  challengeFailed: {
    kind: "CallbackEndpointError",
    message: "That address didn't confirm it wants these updates, so we haven't turned them on. Check the address and try again.",
  },

  badSecret: {
    kind: "InvalidParams",
    message: "The app didn't send a valid security key, so updates weren't turned on. Try connecting the app again.",
  },

  badFilter: {
    kind: "InvalidParams",
    message: "Those settings don't fit this update. Check the options it offers and try again.",
  },

  tooManySubscriptions: {
    kind: "ResourceExhausted",
    message: `You're already following the most updates we allow (${MAX_SUBSCRIPTIONS}). Stop one, then try again.`,
  },

  tooManyStreams: {
    kind: "ResourceExhausted",
    message: `You already have the most live connections we allow open (${MAX_OPEN_STREAMS}). Close one, then try again.`,
  },

  // The delivery mode asked for isn't one this event offers.
  modeNotOffered: {
    kind: "Unsupported",
    message: "We can't send that update that way. Choose one of the ways it offers.",
  },

  // Shown when updates stop because the person left the company.
  noLongerMember: {
    kind: "Forbidden",
    message: "Updates have stopped because you're no longer a member of this company. Ask a company admin if you need access again.",
  },

  // Added to the answer when someone follows the target event and none is set.
  noTargetSet:
    "No monthly target is set yet, so there's nothing to reach. An admin can set one in the company playbook.",

} as const satisfies Record<string, string | EventFailure>;

/** The JSON-RPC error body for a failure: the spec's code and the plain sentence. */
export function eventError(failure: EventFailure): { code: number; message: string } {
  return { code: EVENT_ERROR_CODES[failure.kind], message: failure.message };
}
