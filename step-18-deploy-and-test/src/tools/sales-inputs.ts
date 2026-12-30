import * as z from "zod";
import { dateField } from "./validation";

/**
 * Input and output pieces the sales tools share, so a year means the same
 * thing in every tool and the model sees one wording for it.
 */

export const yearSchema = z
  .number()
  .int()
  .min(2000)
  .max(2100)
  .optional()
  .describe("Only count orders placed in this calendar year, such as 2025. Leave it out for all time.");

export const fromSchema = dateField("from")
  .optional()
  .describe("First day to include, as YYYY-MM-DD, such as 2025-03-01. Leave it out to start from the first order.");

export const toSchema = dateField("to")
  .optional()
  .describe("Last day to include (inclusive), as YYYY-MM-DD, such as 2025-03-31. Leave it out to run to the latest order.");

/** The period in words, for the text reply. */
export function periodText(from: string | null, to: string | null): string {
  if (from && to) return `${from} to ${to}`;
  if (from) return `from ${from}`;
  if (to) return `up to ${to}`;
  return "all time";
}

/** A value in a result row: text, a number, or null for "no value". */
export const cellSchema = z.union([z.string(), z.number(), z.null()]);

export const rowSchema = z
  .record(z.string(), cellSchema)
  .describe("One result row, keyed by column name. Money is in US dollars.");
