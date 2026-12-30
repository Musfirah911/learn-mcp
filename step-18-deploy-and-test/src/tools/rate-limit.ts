import { userState } from "../state/stub";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";
import { tagFailure } from "../observability";

const DEFAULT_LIMIT = 20;
const DEFAULT_READ_LIMIT = 120;
const MINUTE_MS = 60_000;

/** A call to a tool marked `heavy` (Workers AI, a large query) counts as this many reads. */
export const HEAVY_READ_WEIGHT = 4;

/**
 * Counts one write call for this user and returns the error to send back when
 * they are over the limit (20 write calls per rolling minute, set by the
 * WRITE_RATE_LIMIT variable), or undefined when the call may go ahead.
 *
 * The count lives in the user's own UserState object, so it is exact however
 * many copies of the Worker answer. registerTenantTool calls this for every
 * tool that isn't read-only.
 */
export async function rateLimitError(env: { WRITE_RATE_LIMIT: string }, tenant: TenantContext) {
  const parsed = Number(env.WRITE_RATE_LIMIT);
  const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_LIMIT;
  const check = await userState(tenant).checkRate(limit);
  if (check.ok) return undefined;
  const seconds = check.retryAfterSeconds;
  return tagFailure(toolError(
    `You're making changes too quickly. Up to ${limit} changes a minute are allowed, and this one went over that. ` +
      `Nothing was changed. Please wait ${seconds} ${seconds === 1 ? "second" : "seconds"} and try again.`,
  ), "refused", "rate_limit");
}

/**
 * The same for reads (SECURITY.md R9): 120 per rolling minute per user, set by READ_RATE_LIMIT, counted apart
 * from the write limit so a burst of reads never blocks a write. A heavy tool passes HEAVY_READ_WEIGHT, so it
 * uses up the allowance faster. registerTenantTool calls this for every read-only tool, and events/poll too.
 */
export async function readRateLimitError(env: { READ_RATE_LIMIT?: string }, tenant: TenantContext, weight = 1) {
  const parsed = Number(env.READ_RATE_LIMIT);
  const limit = Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_READ_LIMIT;
  const check = await userState(tenant).checkWindow("read", limit, MINUTE_MS, weight);
  if (check.ok) return undefined;
  const seconds = check.retryAfterSeconds;
  return tagFailure(toolError(
    `You're asking for things too quickly. Up to ${limit} requests a minute are allowed, and this one went over that. ` +
      `Nothing was changed. Please wait ${seconds} ${seconds === 1 ? "second" : "seconds"} and try again.`,
  ), "refused", "rate_limit");
}
