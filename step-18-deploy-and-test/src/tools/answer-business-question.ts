import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { forTenant } from "../db/client";
import { QUESTIONS, QUESTION_NAMES, emptyAnswer, rowsAsText, runQuestion, salesFound } from "../sales/questions";
import { withStorage } from "./errors";
import { rowSchema, yearSchema } from "./sales-inputs";

/** Rankings default to a top ten and never return more than 25 rows. */
const DEFAULT_RANKED_LIMIT = 10;
const MAX_RANKED_LIMIT = 25;
/** Other questions return every row up to this cap (60 months is five years). */
const MAX_ROWS = 60;

// The model chooses a question by name. There is no field that could carry
// SQL, a table or a column, and no company field: the company is the one in
// the verified token.
const inputSchema = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe("Which business question to answer. Each one is a fixed, reviewed query; see the tool description."),
  year: yearSchema,
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RANKED_LIMIT)
    .optional()
    .describe(
      `For the rankings (top_products, top_customers, largest_orders): how many to return. Default ${DEFAULT_RANKED_LIMIT}. Ignored by the other questions.`,
    ),
});

const outputSchema = z.object({
  question: z.enum(QUESTION_NAMES).describe("The question that was answered."),
  title: z.string().describe("The question in plain English."),
  year: z.number().int().nullable().describe("The year counted, or null for all time."),
  columns: z.array(z.string()).describe("The columns of each row, in order."),
  rows: z.array(rowSchema).describe("The answer, one row per line of the result."),
  truncated: z.boolean().describe("True if there were more rows than were returned."),
});

const questionList = QUESTION_NAMES.map((name) => `${name} (${QUESTIONS[name].summary})`).join("; ");

export function registerAnswerBusinessQuestion(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the user's company's sales, from the normalized sales database. " +
        "Use it for questions about categories, cities, the largest or average orders, price changes and unsold products, and pick the question that fits; " +
        "call it more than once to combine answers. For totals by month, product or customer, including the top ones, use get_sales_summary. The questions: " +
        questionList +
        ". Optionally narrow to one year, and for rankings choose how many rows. " +
        "It can't run other queries: if no question fits, say which of these come closest. " +
        "To explain the tables use describe_schema; to show how the old flat spreadsheet would have answered, use compare_designs.",
      inputSchema,
      outputSchema,
      access: "read",
      untrustedText: true,
      // Runs a whole-company aggregate on Neon, so it counts as several reads (SECURITY.md R9).
      heavy: true,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, year, limit }, tenant) => {
      const q = QUESTIONS[question];
      const rowLimit = q.ranked ? (limit ?? DEFAULT_RANKED_LIMIT) : MAX_ROWS;
      const forYear = year ?? null;

      return withStorage("answer_business_question", "Try again in a moment.", async () => {
        const { rows, truncated, empty } = await forTenant(env, tenant, async (db) => {
          const answer = await runQuestion(db, question, "normalized", tenant.orgId, forYear, rowLimit);
          // average_order_value is one row of totals even with no orders, and price_changes can be empty either way.
          const nothing = answer.rows.length === 0 || (question === "average_order_value" && answer.rows[0]?.orders === 0);
          // Two questions list things that need no sale in the period, so only the database can say which empty this is.
          return { ...answer, empty: nothing ? emptyAnswer(question, forYear, await salesFound(db, tenant.orgId, forYear)) : null };
        });

        const heading = `${q.title}${forYear === null ? ", all time" : `, ${forYear}`}:`;
        const text =
          empty ?? [heading, ...rowsAsText(q.columns, rows), ...(truncated ? [`Only the first ${rows.length} rows are shown.`] : [])].join("\n");

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: { question, title: q.title, year: forYear, columns: q.columns, rows, truncated },
        };
      });
    },
  );
}
