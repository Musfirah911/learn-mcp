import { userState } from "../state/stub";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";

const DEFAULT_LIMIT = 20;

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
  return toolError(
    `You're making changes too quickly. Up to ${limit} changes a minute are allowed, and this one went over that. ` +
      `Nothing was changed. Please wait ${seconds} ${seconds === 1 ? "second" : "seconds"} and try again.`,
  );
}
