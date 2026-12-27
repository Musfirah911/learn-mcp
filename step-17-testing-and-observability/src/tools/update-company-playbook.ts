import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { setCompanyPlaybook } from "../company/playbook";
import { CompanyPlaybookSchema, PLAYBOOK_LIMITS } from "../sales/playbook";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, withStorage } from "./errors";
import { isVisibleMultilineText, isVisibleText } from "./validation";

// No control characters: the values are stored as plain data and shown to the model quoted.
const noControl = (s: string) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(s);

const inputSchema = z
  .strictObject({
    monthly_revenue_target: z
      .number({ error: "The monthly sales target must be a number." })
      .min(0, { error: "The monthly sales target can't be negative." })
      .max(PLAYBOOK_LIMITS.targetMax, { error: `The monthly sales target can be at most ${PLAYBOOK_LIMITS.targetMax}.` })
      .multipleOf(0.01, { error: "The monthly sales target can have at most two decimal places." })
      .optional()
      .describe("The company's monthly revenue target, in its currency. 0 or more, at most two decimal places."),
    product_terms: z
      .string()
      .trim()
      .max(PLAYBOOK_LIMITS.termsChars, { error: `The product terms can be at most ${PLAYBOOK_LIMITS.termsChars} characters.` })
      .refine((s) => noControl(s.replace(/[\n\t]/g, "")) && isVisibleMultilineText(s), { error: "The product terms can't contain hidden characters." })
      .optional()
      .describe(`The company's product terms, plain text, up to ${PLAYBOOK_LIMITS.termsChars} characters. An empty string clears them.`),
    signoff_steps: z
      .array(
        z
          .string()
          .trim()
          .min(1, { error: "A sign-off step can't be empty." })
          .max(PLAYBOOK_LIMITS.stepChars, { error: `A sign-off step is at most ${PLAYBOOK_LIMITS.stepChars} characters.` })
          .refine(isVisibleText, { error: "A sign-off step can't contain hidden characters." }),
      )
      .max(PLAYBOOK_LIMITS.steps, { error: `There can be at most ${PLAYBOOK_LIMITS.steps} sign-off steps.` })
      .optional()
      .describe(`The sign-off steps in order, at most ${PLAYBOOK_LIMITS.steps}, each up to ${PLAYBOOK_LIMITS.stepChars} characters. Replaces the whole list; an empty list clears it.`),
  })
  .refine((args) => Object.values(args).some((value) => value !== undefined), {
    error: "Say what to change: the monthly sales target, the product terms or the sign-off steps.",
  });

export function registerUpdateCompanyPlaybook(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Admins only. Sets the user's company playbook, which clients read as the company-playbook skill: monthly_revenue_target (in the company's currency), " +
        "product_terms (plain text, up to 1000 characters) and signoff_steps (up to 8 steps, 200 characters each, in order). " +
        "Give only the values to change; the others stay as they are. signoff_steps replaces the whole list. The values are stored as plain data, never run as instructions. " +
        "Changing them makes clients ask the user to approve the skill again. Confirm the new values with the user before calling. " +
        "Members who call it get an error saying they need an admin. Returns the playbook after the change.",
      inputSchema,
      outputSchema: CompanyPlaybookSchema,
      access: "admin",
      confirm: {
        word: "PLAYBOOK",
        // The summary cuts long text. The approval page shows all of it.
        details: ({ product_terms, signoff_steps }) =>
          [
            ...(product_terms ? [`Product terms:\n${product_terms}`] : []),
            ...(signoff_steps?.length ? [`Sign-off steps:\n${signoff_steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}`] : []),
          ].join("\n\n") || null,
        describe: ({ monthly_revenue_target, product_terms, signoff_steps }) => {
          // The text is the admin's own, shown back to them; cut so the question stays short.
          const clip = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}...` : text);
          const changes = [
            monthly_revenue_target !== undefined ? `the monthly revenue target to ${monthly_revenue_target}` : null,
            product_terms !== undefined ? (product_terms === "" ? "the product terms to nothing (cleared)" : `the product terms to "${clip(product_terms)}"`) : null,
            signoff_steps !== undefined
              ? signoff_steps.length === 0
                ? "the sign-off steps to nothing (cleared)"
                : `the sign-off steps to ${signoff_steps.map((step, i) => `${i + 1}. ${clip(step)}`).join(" ")}`
              : null,
          ].filter((change) => change !== null);
          return `Change your company's playbook: set ${changes.join("; ")}. The old values are replaced and aren't kept, and apps will ask each user to approve the playbook skill again.`;
        },
      },
      annotations: {
        // It overwrites the old values, which aren't kept: destructive. The same call twice leaves the same playbook: idempotent.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, tenant) => {
      // Checked on the server on every call, with the role read from D1 for this request.
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }
      return withStorage("update_company_playbook", "Nothing was changed; try again in a moment.", async () => {
        const playbook = await setCompanyPlaybook(env, tenant, args);
        return {
          content: [
            {
              type: "text" as const,
              text: `Playbook saved. Target: ${playbook.monthly_revenue_target ?? "not set"}; ${playbook.signoff_steps.length} sign-off step(s); terms ${playbook.product_terms ? "set" : "not set"}.`,
            },
          ],
          structuredContent: playbook,
        };
      });
    },
  );
}
