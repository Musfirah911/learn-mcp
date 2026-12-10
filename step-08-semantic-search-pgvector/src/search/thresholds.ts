import { TEST_MODEL } from "./vectors.ts";

// The lowest similarity (1 - cosine distance) a passage may have to be used.
// Search always returns the nearest rows, even for a nonsense question, so this
// number is what separates "close enough" from "nearest wrong rule". Each model
// spreads its scores differently, so each has its own. bge-m3's value is a
// starting point: tune it with `npm run eval:retrieval` and record it in NOTES.md.
const THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  "bge-m3": 0.6, // measured: answerable top-1 >= 0.711, off-topic top-1 <= 0.450; 0.50 to 0.70 all score 10/10 and 2/2
};

export function thresholdFor(model: string): number {
  const value = THRESHOLDS[model];
  if (value === undefined) throw new Error(`No similarity threshold for embedding model "${model}".`);
  return value;
}

/** How many passages search_sales_policy returns at most. */
export const POLICY_TOP_K = 3;

// find_products compares a short question with a short description, so real
// matches score lower than policy matches. From `npm run eval:products`: the
// right product scored 0.47 to 0.63, so 0.4 keeps them. Not yet measured against
// off-topic product questions.
const PRODUCT_THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  "bge-m3": 0.4,
};

export function productThresholdFor(model: string): number {
  const value = PRODUCT_THRESHOLDS[model];
  if (value === undefined) throw new Error(`No product similarity threshold for embedding model "${model}".`);
  return value;
}
