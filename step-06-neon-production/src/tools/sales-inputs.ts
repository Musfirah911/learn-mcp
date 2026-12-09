import * as z from "zod";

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

/** A value in a result row: text, a number, or null for "no value". */
export const cellSchema = z.union([z.string(), z.number(), z.null()]);

export const rowSchema = z
  .record(z.string(), cellSchema)
  .describe("One result row, keyed by column name. Money is in US dollars.");
