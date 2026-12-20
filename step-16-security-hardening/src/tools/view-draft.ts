import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { userState } from "../state/stub";
import { registerTenantTool } from "../tenant/tool";
import { draftResult, draftSchema } from "./draft-shared";

// No user or company argument: the draft belongs to the caller's own UserState object, named from the token.
export function registerViewDraft(server: McpServer, _env: Env): void {
  registerTenantTool(
    server,
    "view_draft",
    {
      title: "View the draft order",
      description: "Shows the user's draft order: the customer and each product with its quantity. Changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: draftSchema,
      access: "read",
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, tenant) => {
      const draft = await userState(tenant).getDraft();
      return draftResult(draft, draft ? `The draft has ${draft.items.length} product(s):` : "There is no draft order. Use add_to_draft to start one.");
    },
  );
}
