import { textOf } from "./types.ts";

// What a widget may put on screen when something fails. A reason the server wrote in plain words is shown
// as it is. Anything else becomes a general sentence, and the console gets a note without the message.

export const connectFailed = "This view couldn't connect to Stockroom. Close it and ask again in the chat.";
export const CREATE_UNCONFIRMED = "We couldn't confirm that the order was created. Check your orders before you try again.";
export const PAGE_FAILED = "That page couldn't be loaded. Please try again.";
export const VIEW_FAILED = "That view couldn't be loaded. Please try again.";

// Replies the MCP library writes itself, not the server's own words.
const LIBRARY_REPLY = /^(Input validation error|Output validation error|MCP error|Tool \S+ (not found|disabled))/;

/** Logs only the error's name and code: a message can quote a customer's name, a value or a token. */
export function logFailure(where: string, error: unknown): void {
  const { name, code } = (typeof error === "object" && error !== null ? error : {}) as { name?: unknown; code?: unknown };
  console.error("stockroom widget failure", {
    where,
    name: typeof name === "string" ? name : "unknown",
    ...(typeof code === "number" ? { code } : {}),
  });
}

/** The reply's own words when they are the server's, otherwise the general sentence. */
export function shownReason(where: string, result: Parameters<typeof textOf>[0], general: string): string {
  const reason = textOf(result);
  if (reason && !LIBRARY_REPLY.test(reason)) return reason;
  logFailure(where, { name: reason ? "LibraryReply" : "EmptyReply" });
  return general;
}
