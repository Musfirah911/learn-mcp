import * as z from "zod";
import { type CompanySettings, MAX_THRESHOLD } from "../sales/settings";

/** Shared by the two settings tools: input rules and the text summary. */

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

// MAX_THRESHOLD lives with the store (src/sales/settings.ts), which also checks it; re-exported for the tools.
export { MAX_THRESHOLD };

/** True for a currency code the runtime knows (ISO 4217), such as USD or PKR. */
function isKnownCurrency(code: string): boolean {
  return Intl.supportedValuesOf("currency").includes(code);
}

export const currencyInput = z
  .string()
  .trim()
  .toUpperCase()
  // A length limit as well as the pattern, so the advertised schema bounds the text. abort stops the checks after
  // it, so a too-long value gets this sentence once, not twice.
  .max(3, { error: "currency must be a three-letter ISO 4217 code, such as USD, EUR or PKR.", abort: true })
  .regex(/^[A-Z]{3}$/, { error: "currency must be a three-letter ISO 4217 code, such as USD, EUR or PKR." })
  .refine(isKnownCurrency, { error: "currency isn't a known ISO 4217 code. Use one such as USD, EUR or PKR." })
  .describe("Three-letter ISO 4217 currency code, such as USD, EUR or PKR.");

export const monthInput = z
  .number({ error: "fiscal_year_start_month must be a whole number from 1 to 12." })
  .int({ error: "fiscal_year_start_month must be a whole number from 1 to 12." })
  .min(1, { error: "fiscal_year_start_month must be from 1 (January) to 12 (December)." })
  .max(12, { error: "fiscal_year_start_month must be from 1 (January) to 12 (December)." })
  .describe("The month the fiscal year starts: 1 = January ... 7 = July ... 12 = December.");

export const thresholdInput = z
  .number({ error: "sales_threshold must be a number." })
  .min(0, { error: "sales_threshold can't be negative. Use 0 for no threshold." })
  .max(MAX_THRESHOLD, { error: `sales_threshold can be at most ${MAX_THRESHOLD}.` })
  .multipleOf(0.01, { error: "sales_threshold can have at most two decimal places." })
  .describe("An order total at or above this, in the company's currency, counts as a large sale. 0 = no threshold.");

export function describeSettings(s: CompanySettings): string {
  return [
    `- Currency: ${s.currency}`,
    `- Fiscal year starts: ${MONTHS[s.fiscal_year_start_month - 1]} (month ${s.fiscal_year_start_month})`,
    `- Sales threshold: ${s.sales_threshold > 0 ? `${s.sales_threshold.toFixed(2)} ${s.currency}` : "none set"}`,
    `- Last changed: ${s.updated_at}`,
  ].join("\n");
}
