import * as z from "zod";

/**
 * Input rules shared by every tool, so "a name", "a date" and "an ID" mean the
 * same thing everywhere and the model reads one wording for each refusal.
 *
 * Why control and invisible characters are refused: text from a tool's
 * arguments is stored, searched and read back to the model later. A NUL byte
 * makes Postgres fail, and bidi controls, zero-width characters and line
 * separators let text look different from what it is, which is how an
 * injected instruction hides inside a name.
 */

/** C0 and C1 controls, zero-width and bidi controls, line and paragraph separators, and the byte-order mark. */
const HIDDEN = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
/** The same, except tab, line feed and carriage return, for text that may run over several lines. */
const HIDDEN_BUT_NEWLINES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;

/** True when the text has none of the characters above. */
export const isVisibleText = (text: string): boolean => !HIDDEN.test(text);
/** Like isVisibleText, but a tab, line feed or carriage return is fine. */
export const isVisibleMultilineText = (text: string): boolean => !HIDDEN_BUT_NEWLINES.test(text);

/** The refusal for text with a hidden character, in plain words. */
export const hiddenCharacterError = (label: string) => ({
  error: `${label} can't contain control or invisible characters. Remove them and try again.`,
});

/** The text with every hidden character (newlines included) removed. For quoting values in a reply, never for storing. */
export const stripHidden = (text: string): string => text.replace(new RegExp(HIDDEN, "g"), " ");

/** One line of text: trimmed, 1 to `max` characters, no hidden characters. */
export function text(label: string, max: number, min = 1) {
  return z
    .string()
    .trim()
    .min(min, { error: `${label} can't be empty.` })
    .max(max, { error: `${label} is at most ${max} characters.` })
    .refine(isVisibleText, hiddenCharacterError(label));
}

/** Text that may run over several lines, up to `max` characters. */
export function multilineText(label: string, max: number, min = 1) {
  return z
    .string()
    .min(min, { error: `${label} can't be empty.` })
    .max(max, { error: `${label} is at most ${max} characters.` })
    .refine(isVisibleMultilineText, hiddenCharacterError(label));
}

/** The first and last day any tool accepts. Wide enough for real data, narrow enough to rule out year 0000 and 9999. */
export const EARLIEST_DATE = "2000-01-01";
export const LATEST_DATE = "2100-12-31";

/** A calendar day written YYYY-MM-DD, between EARLIEST_DATE and LATEST_DATE. */
export function dateField(label: string) {
  return z.iso
    .date({ error: `${label} must be a date written YYYY-MM-DD, such as 2025-03-01.` })
    .refine((day) => day >= EARLIEST_DATE && day <= LATEST_DATE, {
      error: `${label} must be between ${EARLIEST_DATE} and ${LATEST_DATE}.`,
    });
}
