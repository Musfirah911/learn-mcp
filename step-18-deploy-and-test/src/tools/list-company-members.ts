import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { errorCode } from "../db/client";
import { adminOnlyError, toolError } from "./errors";
import { quoteValue } from "./untrusted";
import { tagFailure, safeConsole } from "../observability";

/** A company's member list can be long; one page is plenty for a chat. */
const MAX_MEMBERS = 100;

// No input at all: the company is the one the caller connected with, read from
// the verified token. A companyId argument would let the model ask for any company.
const inputSchema = z.strictObject({});

const memberSchema = z.object({
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.enum(["admin", "member"]).describe("admin can manage the company; member can use it."),
  joinedAt: z.string().describe("When they joined the company, as an ISO 8601 timestamp in UTC."),
});

const outputSchema = z.object({
  members: z.array(memberSchema).describe(`The company's members, oldest first, up to ${MAX_MEMBERS}.`),
  truncated: z.boolean().describe(`True if the company has more than ${MAX_MEMBERS} members and only the first ones are shown.`),
});

export function registerListCompanyMembers(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admins only. Lists the people in the user's company, with each person's name, email, role (admin or member) and when they joined. Use it when an admin asks who is in their company or team, or what role someone has. Members who call it get an error saying they need an admin.",
      inputSchema,
      outputSchema,
      access: "admin",
      untrustedText: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) => {
      const { orgId, role } = tenant;

      // Checked on every call, on the server, with the role the guard read from
      // the database for this request. Hiding the tool from members wouldn't be
      // enough: anyone who knows its name can still call it.
      if (role !== "admin") {
        return adminOnlyError();
      }

      let rows;
      try {
        ({ results: rows } = await env.AUTH_DB
          .prepare(
            `SELECT u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS "joinedAt"
               FROM "member" m JOIN "user" u ON u."id" = m."userId"
              WHERE m."organizationId" = ?
              ORDER BY m."createdAt"
              LIMIT ?`,
          )
          .bind(orgId, MAX_MEMBERS + 1) // one extra row tells us whether there are more
          .all<{ name: string; email: string; role: string; joinedAt: string | number }>());
      } catch (error) {
        // Only the error code: a D1 error message can quote the values it was given.
        safeConsole.error(JSON.stringify({ tool: "list_company_members", event: "db_error", code: errorCode(error) }));
        return tagFailure(toolError("The member list couldn't be read just now. Try again in a moment."), "error", "storage");
      }

      const truncated = rows.length > MAX_MEMBERS;
      const members = rows.slice(0, MAX_MEMBERS).map((row) => ({
        name: row.name,
        email: row.email,
        // Better Auth's "owner" (and any role list containing admin) counts as admin here.
        role: /\b(admin|owner)\b/.test(row.role) ? ("admin" as const) : ("member" as const),
        joinedAt: new Date(row.joinedAt).toISOString(),
      }));

      const lines = members.map((m) => `- ${quoteValue(m.name)} <${m.email}>, ${m.role}`);
      const text = [
        `Your company has ${members.length}${truncated ? "+" : ""} member${members.length === 1 ? "" : "s"}:`,
        ...lines,
        ...(truncated ? [`Only the first ${MAX_MEMBERS} are shown.`] : []),
      ].join("\n");

      return { content: [{ type: "text", text }], structuredContent: { members, truncated } };
    },
  );
}
