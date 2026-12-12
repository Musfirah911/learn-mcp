import * as z from "zod";
import type { Draft } from "../state/user-state";

// The draft order: built over several calls, kept in the caller's own
// UserState Durable Object (src/state/), sent to Neon only by submit_draft.
// No tool takes a user or company: the object is named from the token.

export const draftSchema = z.object({
  has_draft: z.boolean(),
  draft_id: z.string().nullable().describe("Identifies this draft. A new one starts after each submit or clear."),
  customer: z.string().nullable().describe("Who the order is for, as given. Checked only when the draft is submitted."),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })).describe("The products so far, in the order added."),
  item_count: z.number().int(),
});

export function draftResult(draft: Draft | null, headline: string) {
  const items = draft?.items ?? [];
  const text = [
    headline,
    ...(draft
      ? [
          `Customer: ${draft.customer ?? "not set yet"}`,
          ...items.map((i) => `- ${i.product}: ${i.quantity}`),
        ]
      : []),
  ].join("\n");
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      has_draft: draft !== null,
      draft_id: draft?.draftId ?? null,
      customer: draft?.customer ?? null,
      items,
      item_count: items.length,
    },
  };
}
