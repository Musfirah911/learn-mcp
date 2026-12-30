import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { MAX_COMPANIES, listMyCompanies } from "../company/members";
import { registerTenantTool } from "../tenant/tool";
import { withStorage } from "./errors";
import { quoteValue } from "./untrusted";

// No input: the list is always the caller's own, by the user in the token.
const inputSchema = z.strictObject({});

const outputSchema = z.object({
  companies: z
    .array(
      z.object({
        name: z.string().describe("The company's name."),
        role: z.enum(["admin", "member"]).describe("The user's role in that company."),
        current: z.boolean().describe("True for the company this connection works in."),
      }),
    )
    .describe(`Every company the user belongs to, by name, up to ${MAX_COMPANIES}.`),
  truncated: z.boolean().describe(`True if the user is in more than ${MAX_COMPANIES} companies.`),
});

const HOW_TO_SWITCH =
  "To work in another company, disconnect this app (or remove the connector) and connect it again, then choose that company when you sign in. " +
  "No tool can change the company a connection works in.";

export function registerListMyCompanies(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "Lists every company the user belongs to, with their role in each, and marks the one this connection works in. " +
        "Use it when the user asks which companies they're in, which company they're working in now, or how to work in another company. " +
        "It can't switch companies: a connection works in one company for its whole life, so to use another the user must disconnect and reconnect the app and pick it when signing in. Tell them so.",
      inputSchema,
      outputSchema,
      access: "read",
      untrustedText: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) =>
      withStorage("list_my_companies", "Try again in a moment.", async () => {
        const { companies, truncated } = await listMyCompanies(env.AUTH_DB, tenant);
        const lines = companies.map((c) => `- ${quoteValue(c.name)} (${c.role})${c.current ? ": this connection works here" : ""}`);
        const text = [
          `You belong to ${companies.length}${truncated ? "+" : ""} compan${companies.length === 1 ? "y" : "ies"}:`,
          ...lines,
          HOW_TO_SWITCH,
        ].join("\n");
        return { content: [{ type: "text" as const, text }], structuredContent: { companies, truncated } };
      }),
  );
}
