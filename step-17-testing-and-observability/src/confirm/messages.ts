/**
 * What a person is told when a confirmation can't go ahead. These are the
 * wordings from SECURITY.md section 7, written for someone with no technical
 * background: what happened, and what to do next. Every one starts or ends
 * with "nothing was changed" because that is the first thing a person wants to
 * know. A confirmation refusal is a tool error result (isError), like the other
 * expected refusals in src/tools/errors.ts, so the model can read it and say it.
 */

/** The person answered no, or closed the form. */
export const DECLINED = "You said no, so nothing was changed.";

/** The confirmation is older than its few minutes. */
export const EXPIRED =
  "That confirmation took too long and has expired, so nothing was changed. Please ask again and confirm within a few minutes.";

/** The tool or its arguments are not the ones the person confirmed. */
export const DETAILS_CHANGED =
  "The details changed after you confirmed, so nothing was done. Please check the new details and confirm again.";

/**
 * The confirmation was made by someone else (another user or another company),
 * was altered on the way, or has already been used once. One sentence for all
 * of them, so the refusal can't be used to tell which.
 */
export const SOMEONE_ELSE = "This confirmation belongs to someone else, so it can't be used. Nothing was changed.";

/** They chose "Don't approve" on the approval page, and the app asked for the same thing again. */
export const DECLINED_ON_PAGE = `${DECLINED} If you have changed your mind, wait a few minutes and ask again.`;

/** What they approved on the page isn't what would happen now, for example because the draft changed since. */
export const CHANGED_SINCE_APPROVED = "The details changed after you approved, so nothing was done.";

/** An earlier request for the same thing ran out of time. The new question follows. */
export const EARLIER_EXPIRED = "The earlier request has expired, so nothing was changed.";

/** Two calls arrived for one yes. */
export const ALREADY_USED = "That approval was already used once, so nothing more was done.";

/** Nothing was confirmed yet. */
export const MISSING = "This needs your confirmation first. Nothing has been changed yet.";

/** The word typed into the form is not the one asked for. */
export const wordMismatch = (word: string) => `What you typed didn't match ${word}, so nothing was changed.`;

/**
 * The server can't ask (REQUEST_STATE_SECRET is missing or too short, or it
 * doesn't know its own address for the approval link). Not in section 7: it is our fault, not the person's. The gate fails
 * closed, so nothing runs without a confirmation.
 */
export const UNAVAILABLE =
  "Stockroom can't ask for your confirmation right now because of a problem on our side, so nothing was changed. Please try again later, or contact Stockroom support if it keeps happening.";
