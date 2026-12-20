import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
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
      inputSchema: z.strictObject({}),
      outputSchema: draftSchema,
      access: "write",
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
