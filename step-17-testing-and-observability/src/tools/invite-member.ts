import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_PENDING_INVITATIONS, inviteMember } from "../company/members";
import { confirmationTokenField } from "../confirm/gate";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, toolError, withStorage } from "./errors";

const inputSchema = z.strictObject({
  email: z
    .email({ error: "email must be an email address, such as name@example.com." })
    .max(254, { error: "email is at most 254 characters." })
    .toLowerCase()
    .describe("The email address of the person to invite. They must sign in with exactly this address to accept."),
  role: z
    .enum(["member", "admin"], { error: 'role must be "member" or "admin".' })
    .default("member")
    .describe("member (the default) can use the company's data; admin can also manage settings and members."),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  email: z.string().describe("The invited address."),
  role: z.enum(["admin", "member"]).describe("The role they get when they accept."),
  status: z
    .enum(["created", "existing", "replaced"])
    .describe("created: a new invitation. existing: the same invitation was already pending. replaced: a pending invitation with another role was cancelled and this one made."),
  accept_url: z.string().describe("The link the invitee opens, signed in, to accept. Stockroom sends no email: the admin passes it on."),
  expires_at: z.string().describe("When the invitation expires, ISO 8601 in UTC."),
});

export function registerInviteMember(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Admins only. Invites someone to the user's company by email, as a member (default) or an admin, and returns a link for them to accept. " +
        "Stockroom sends no email: give the link to the user to pass on. The invitee opens it, signs in (or creates an account) with exactly that email address, " +
        "and can accept only once Stockroom has verified that address. The invitation expires after 48 hours. " +
        "Calling again for the same email and role returns the same pending invitation; a different role replaces it. Members who call it get an error saying they need an admin.",
      inputSchema,
      outputSchema,
      access: "admin",
      // An invitation gives someone outside the company access to its data, so the user is asked, not the model.
      // It isn't destructive, so the registration check wouldn't demand this; it is set because of what it grants.
      confirm: {
        word: "INVITE",
        describe: ({ email, role }) =>
          `Invite ${email} to your company as ${role === "admin" ? "an admin" : "a member"}. Once they accept, they can read your company's sales data and make changes in it${role === "admin" ? ", and manage its settings and members" : ""}. ` +
          "Stockroom sends no email: you get a link to pass on, and only someone who signs in with exactly that address can accept it. The invitation expires after 48 hours.",
      },
      annotations: {
        // Adds a pending invitation and never removes access. Repeating the
        // same call leaves the same single invitation: idempotent.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ email, role }, tenant) => {
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      return withStorage("invite_member", "No invitation was made; try again in a moment.", async () => {
        const outcome = await inviteMember(env, tenant, email, role);
        if (!outcome.ok) {
          return toolError(
            outcome.reason === "already_member"
              ? `No invitation was made: ${email} is already a member of your company. list_company_members shows their role.`
              : `No invitation was made: your company already has ${MAX_PENDING_INVITATIONS} pending invitations. Wait for some to be accepted or to expire after 48 hours.`,
          );
        }

        const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(outcome.invitationId)}`;
        const lead = {
          created: `Invited ${email} as ${role}.`,
          existing: `${email} already had a pending invitation as ${role}; here it is again.`,
          replaced: `${email} is now invited as ${role}; their earlier invitation with another role was cancelled.`,
        }[outcome.status];
        const text = [
          lead,
          `Stockroom sends no email, so send them this link yourself: ${acceptUrl}`,
          `They must sign in with ${email}, and that address must be verified by Stockroom before they can accept. It expires ${outcome.expiresAt}.`,
          "After accepting, they connect the app and choose your company when they sign in.",
        ].join("\n");

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { email, role, status: outcome.status, accept_url: acceptUrl, expires_at: outcome.expiresAt },
        };
      });
    },
  );
}
