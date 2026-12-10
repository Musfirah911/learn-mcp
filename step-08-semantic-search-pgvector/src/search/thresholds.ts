import { TEST_MODEL } from "./vectors.ts";

// The lowest similarity (1 - cosine distance) a passage may have to be used.
// Search always returns the nearest rows, even for a nonsense question, so this
// number is what separates "close enough" from "nearest wrong rule". Each model
// spreads its scores differently, so each has its own. bge-m3's value is a
// starting point: tune it with `npm run eval:retrieval` and record it in NOTES.md.
const THRESHOLDS: Record<string, number> = {
  [TEST_MODEL]: 0.3,
  "bge-m3": 0.5,
};

export function thresholdFor(model: string): number {
  const value = THRESHOLDS[model];
  if (value === undefined) throw new Error(`No similarity threshold for embedding model "${model}".`);
  return value;
}

/** How many passages search_sales_policy returns at most. */
export const POLICY_TOP_K = 3;
