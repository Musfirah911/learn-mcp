import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { setCompanySettings } from "../company/settings";
import { CONFIRMATION_TOKEN, confirmationTokenField } from "../confirm/gate";
import { CompanySettingsSchema } from "../sales/settings";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, toolError, withStorage } from "./errors";
import { MONTHS, currencyInput, describeSettings, monthInput, thresholdInput } from "./settings-inputs";

// Only the three values an admin may change, each optional; at least one.
const inputSchema = z
  .strictObject({
    currency: currencyInput.optional(),
    fiscal_year_start_month: monthInput.optional(),
    sales_threshold: thresholdInput.optional(),
    confirmation_token: confirmationTokenField,
  })
  // The confirmation token isn't a setting, so it doesn't count as something to change.
  .refine((args) => Object.entries(args).some(([key, value]) => key !== CONFIRMATION_TOKEN && value !== undefined), {
    error: "Say what to change: the currency, the month your financial year starts, or the large-sale amount.",
  });

const outputSchema = CompanySettingsSchema;

export function registerUpdateCompanySettings(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Admins only. Changes the user's company settings: currency (ISO 4217 code), fiscal_year_start_month (1 = January) and sales_threshold " +
        "(an order total at or above which a sale counts as large, in the company's currency). Give only the values to change; the others stay as they are. " +
        "Changing the currency only changes the label the company reports in: existing amounts are not converted. " +
        "Confirm the new values with the user before calling. Members who call it get an error saying they need an admin. Returns the settings after the change.",
      inputSchema,
      outputSchema,
      access: "admin",
      confirm: {
        word: "SETTINGS",
        describe: ({ currency, fiscal_year_start_month, sales_threshold }) => {
          const changes = [
            currency !== undefined ? `the currency to ${currency} (only the label changes: existing amounts are not converted)` : null,
            fiscal_year_start_month !== undefined ? `the fiscal year start to ${MONTHS[fiscal_year_start_month - 1]}` : null,
            sales_threshold !== undefined ? `the large-sale threshold to ${sales_threshold > 0 ? sales_threshold.toFixed(2) : "none"}` : null,
          ].filter((change) => change !== null);
          return `Change your company's settings: set ${changes.join("; ")}. The old values aren't kept anywhere, so the only way back is to set them again.`;
        },
      },
      annotations: {
        // It overwrites the old values, which aren't kept anywhere, so it is
        // destructive. The same call twice leaves the same settings: idempotent.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, tenant) => {
      // Checked on the server, on every call, with the role the guard read from
      // D1 for this request. A member who knows the tool's name gets this.
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      return withStorage("update_company_settings", "Nothing was changed; try again in a moment.", async () => {
        const settings = await setCompanySettings(env, tenant, args);
        if (!settings) {
          return toolError(
            "Nothing was changed: this company has no settings yet. Stockroom support has to finish setting the company up first.",
          );
        }
        return {
          content: [{ type: "text" as const, text: `Settings saved. Your company's settings are now:\n${describeSettings(settings)}` }],
          structuredContent: settings,
        };
      });
    },
  );
}
