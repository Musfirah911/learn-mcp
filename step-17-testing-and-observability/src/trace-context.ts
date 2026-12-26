import * as z from "zod";

/**
 * Where a queue message or a Workflow run came from: the trace of the tool call that started it.
 *
 * Cloudflare does not join a consumer's or a Workflow's trace to the caller's, so these IDs are only written
 * on the consumer's spans, to find the other trace by hand (OBSERVABILITY.md). Nothing is ever decided from
 * them: the company and user still come from the tenant envelope. Optional, so messages sent before this
 * existed still work, and a malformed value is dropped instead of rejecting the message.
 */
export const TraceContextSchema = z
  .strictObject({ traceId: z.string().regex(/^[0-9a-f]{32}$/), spanId: z.string().regex(/^[0-9a-f]{16}$/) })
  .optional()
  .catch(undefined);

export type TraceContext = z.infer<typeof TraceContextSchema>;
