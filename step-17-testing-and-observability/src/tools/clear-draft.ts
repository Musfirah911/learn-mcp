import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { userState } from "../state/stub";
import { registerTenantTool } from "../tenant/tool";
import { draftResult, draftSchema } from "./draft-shared";
import { toolError } from "./errors";

// No user or company argument: the draft belongs to the caller's own UserState object, named from the token.
export function registerClearDraft(server: McpServer, _env: Env): void {
  registerTenantTool(
    server,
    "clear_draft",
    {
      title: "Discard the draft order",
      description:
        "Throws away the user's whole draft order. This can't be undone, so confirm with the user first. " +
        "It does not touch orders already submitted. It is also how to abandon a draft whose submit result is unknown.",
      inputSchema: z.strictObject({ confirmation_token: confirmationTokenField }),
      outputSchema: draftSchema,
      access: "write",
      confirm: {
        word: "DISCARD",
        describe: async (_args, tenant) => {
          const draft = await userState(tenant).getDraft();
          // Nothing to throw away: the answer the tool itself gives, without asking.
          if (!draft) return draftResult(null, "There was no draft to discard.");
          const items = draft.items.map((item) => `${item.quantity} x ${item.product}`).join(", ");
          return `Discard your whole draft order${draft.customer ? ` for ${draft.customer}` : ""}: ${items || "no products yet"}. This can't be undone. Orders you already submitted are not touched.`;
        },
      },
      annotations: {
        // Deletes the draft's contents for good, but it is safe to repeat.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) => {
      const outcome = await userState(tenant).clearDraft();
      if (outcome === "in_progress") {
        return toolError("The draft is being submitted right now, so it can't be cleared. Wait a minute, then call view_draft.");
      }
      return draftResult(null, outcome === "cleared" ? "The draft was discarded." : "There was no draft to discard.");
    },
  );
}
