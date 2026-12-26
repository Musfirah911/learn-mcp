import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { waitUntil } from "cloudflare:workers";
import { removeMember } from "../company/members";
import { errorCode } from "../db/client";
import { confirmationTokenField } from "../confirm/gate";
import { dropSubscriber } from "../events/consumer";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, toolError, withStorage } from "./errors";
import { quoteValue } from "./untrusted";
import { safeConsole } from "../observability";

// By email, never by user ID: no tool takes a user or company ID. The lookup
// only ever happens inside the caller's own company.
const inputSchema = z.strictObject({
  email: z
    .email({ error: "email must be an email address, such as name@example.com." })
    .max(254, { error: "email is at most 254 characters." })
    .toLowerCase()
    .describe("The email address of the member to remove, as list_company_members shows it."),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  name: z.string().describe("The removed member's name."),
  email: z.string().describe("Their email address."),
  role: z.enum(["admin", "member"]).describe("The role they had."),
  cancelled_invitations: z.number().int().describe("Pending invitations to this company for that email that were cancelled too."),
});

export function registerRemoveMember(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Admins only. Removes someone from the user's company by email. They lose access on their very next request, even from an app that is still connected. " +
        "Their account and their other companies are untouched; to come back they need a new invitation. " +
        "This can't be undone here, so confirm the person with the user first (list_company_members shows who is in the company). " +
        "An admin can't remove themselves. Members who call it get an error saying they need an admin.",
      inputSchema,
      outputSchema,
      access: "admin",
      untrustedText: true,
      // The server asks the user, however sure the model is (src/confirm/gate.ts). Members are refused before being asked.
      confirm: {
        word: "REMOVE",
        describe: ({ email }) =>
          `Remove ${email} from your company. They lose access on their very next request, even from an app that is still connected, and they need a new invitation to come back. Their account and their other companies are not touched. This can't be undone here.`,
      },
      annotations: {
        // Takes away someone's access: destructive. Removing the same person
        // again changes nothing more: idempotent.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email }, tenant) => {
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      return withStorage("remove_member", "Nobody was removed; try again in a moment.", async () => {
        const outcome = await removeMember(env, tenant, email);
        if (!outcome.ok) {
          const reasons = {
            // The same words whether the address is unknown or belongs to
            // someone in another company (TENANCY.md section 4.7).
            not_found: `Nobody was removed: your company has no member with the email ${email}. list_company_members shows who is in it.`,
            self: "Nobody was removed: you can't remove yourself. Another admin in your company has to do it.",
            owner: `Nobody was removed: ${email} is the company's owner, who can't be removed with this tool. Contact Stockroom support.`,
          };
          return toolError(reasons[outcome.reason]);
        }

        // Step 15: end their updates and live connections now. In the background,
        // because it may tell a slow address. If it fails, the check before
        // every delivery still stops them.
        waitUntil(
          dropSubscriber(tenant.orgId, outcome.userId).catch((error: unknown) => {
            safeConsole.error(JSON.stringify({ event: "drop_subscriptions_failed", requestId: tenant.requestId, code: errorCode(error) }));
          }),
        );

        const text =
          `Removed ${quoteValue(outcome.name)} <${outcome.email}> (${outcome.role}) from your company. Their next request is refused.` +
          (outcome.cancelledInvitations > 0 ? ` Also cancelled ${outcome.cancelledInvitations} pending invitation(s) for that address.` : "");
        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            name: outcome.name,
            email: outcome.email,
            role: outcome.role,
            cancelled_invitations: outcome.cancelledInvitations,
          },
        };
      });
    },
  );
}
