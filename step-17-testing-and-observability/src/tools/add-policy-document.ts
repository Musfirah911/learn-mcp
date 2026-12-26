import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { confirmationTokenField } from "../confirm/gate";
import { forTenant } from "../db/client";
import { embed } from "../search/embed";
import { replacePolicyDocument } from "../search/queries";
import { DOCUMENT_NAME, MAX_POLICY_BYTES, PolicyError, splitPolicy } from "../search/split";
import { registerTenantTool } from "../tenant/tool";
import { adminOnlyError, toolError, withStorage } from "./errors";
import { multilineText } from "./validation";
import { tagFailure } from "../observability";

// No company field: it comes from the verified token. The text limit here is
// a backstop at twice the real one (characters can be several bytes, so it can
// never refuse text that fits in 20 KB); splitPolicy gives the clear "too
// large" message at MAX_POLICY_BYTES, and the model then knows what to cut.
const inputSchema = z.strictObject({
  document: z
    .string()
    .trim()
    // The same 64 the pattern allows, as a length limit the advertised schema shows. abort: one message, not two.
    .max(64, { error: "The document name must be 1 to 64 characters: lower-case letters, digits and hyphens, starting with a letter or digit, such as \"discounts\".", abort: true })
    .regex(DOCUMENT_NAME, { error: "The document name must be 1 to 64 characters: lower-case letters, digits and hyphens, starting with a letter or digit, such as \"discounts\"." })
    .describe('The document\'s name: lower-case letters, digits and hyphens, such as "discounts". Reusing a name replaces that document.'),
  text: multilineText("The policy text", MAX_POLICY_BYTES * 2)
    .describe('The policy as markdown: an optional "# Title" line, then one rule per numbered line ("1. ...", "2. ...").'),
  confirmation_token: confirmationTokenField,
});

const outputSchema = z.object({
  document: z.string(),
  title: z.string(),
  passages: z.number().int().describe("How many rules (passages) are now stored for this document."),
  replaced: z.boolean().describe("True when an earlier version of this document was replaced."),
});

export function registerAddPolicyDocument(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admins only. Stores a policy document for the user's company, one searchable passage per numbered rule, and replaces any earlier version with the same name. " +
        "The old version is deleted, so confirm with the user before replacing a document that already exists. " +
        "Documents over 20 KB or without numbered rules are refused. Members get an error saying they need an admin.",
      inputSchema,
      outputSchema,
      access: "admin",
      confirm: {
        word: "REPLACE",
        // The same split the tool does, so a document it would refuse is refused before anyone is asked.
        describe: ({ document, text }) => {
          try {
            const split = splitPolicy(document, text);
            return `Store the policy document "${split.documentId}" (${split.title}) with ${split.passages.length} searchable rules. If your company already has a document with that name, it is deleted and replaced, and this can't be undone.`;
          } catch (error) {
            if (error instanceof PolicyError) return toolError(`Nothing was changed. ${error.message}`);
            throw error;
          }
        },
      },
      annotations: {
        // Replacing a version deletes the old rules. Repeating the same call
        // leaves the same stored document: idempotent.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document, text }, tenant) => {
      if (tenant.role !== "admin") {
        return adminOnlyError();
      }

      let split;
      try {
        split = splitPolicy(document, text);
      } catch (error) {
        if (error instanceof PolicyError) return toolError(`Nothing was changed. ${error.message}`);
        throw error;
      }

      // Embed outside the transaction. If it fails, nothing has been written.
      let embedded;
      try {
        embedded = await embed(env, split.passages.map((p) => p.content));
      } catch {
        return tagFailure(toolError("The rules couldn't be saved just now, so nothing was changed. Try again in a moment."), "error", "storage");
      }
      const passages = split.passages.map((p, i) => ({ ...p, vector: embedded.vectors[i]! }));

      return withStorage("add_policy_document", "Nothing was changed; try again in a moment.", async () => {
        const before = await forTenant(env, tenant, (db) =>
          replacePolicyDocument(db, tenant.orgId, split.documentId, split.title, passages, embedded.model),
        );
        const replaced = before > 0;
        const summary = `${replaced ? "Replaced" : "Added"} "${split.documentId}" (${split.title}) with ${passages.length} searchable rules.`;
        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: { document: split.documentId, title: split.title, passages: passages.length, replaced },
        };
      });
    },
  );
}


