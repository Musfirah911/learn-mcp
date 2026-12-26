import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { getCompanySettings } from "../company/settings";
import { CompanySettingsSchema } from "../sales/settings";
import { registerTenantTool } from "../tenant/tool";
import { toolError, withStorage } from "./errors";
import { MONTHS, describeSettings } from "./settings-inputs";

// No input: the settings are always the caller's company's, from the token.
const inputSchema = z.strictObject({});

const outputSchema = CompanySettingsSchema;

export function registerGetCompanySettings(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Shows the user's company settings: the currency it reports in, the month its fiscal year starts, and its sales threshold " +
        "(an order total at or above which a sale counts as large). Any member can read them. " +
        "Use it when an answer depends on the fiscal year or what counts as a large sale." +
        ` Months are numbers, 1 = ${MONTHS[0]}.`,
      inputSchema,
      outputSchema,
      access: "read",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, tenant) =>
      withStorage("get_company_settings", "Try again in a moment.", async () => {
        const read = await getCompanySettings(env, tenant);
        if (!read) {
          return toolError(
            "This company has no settings yet, so they can't be shown. Stockroom support has to finish setting the company up; nothing you can change here fixes it.",
          );
        }
        return {
          content: [{ type: "text" as const, text: `Your company's settings:\n${describeSettings(read.settings)}` }],
          structuredContent: read.settings,
        };
      }),
  );
}
