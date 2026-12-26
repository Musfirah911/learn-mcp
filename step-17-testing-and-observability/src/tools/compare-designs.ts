import type { McpServer } from "@modelcontextprotocol/server";
import { registerTenantTool } from "../tenant/tool";
import * as z from "zod";
import { forTenant } from "../db/client";
import { MAX_EXAMPLES, anomalyKinds, findAnomalies, flatRowCount } from "../sales/anomalies";
import { COMPARABLE_QUESTIONS, QUESTIONS, type Row, runQuestion } from "../sales/questions";
import { toolError, withStorage } from "./errors";
import { rowSchema, yearSchema } from "./sales-inputs";
import { quoteValue } from "./untrusted";

/** Both designs return every row up to this cap, so the whole answer is compared. */
const MAX_ROWS = 60;
/** Enough differences to make the point without flooding the model's context. */
const MAX_DIFFERENCES = 20;

const inputSchema = z.strictObject({
  question: z
    .enum(COMPARABLE_QUESTIONS)
    .describe("Which business question to ask both designs. Only these six can be asked of the old spreadsheet."),
  year: yearSchema,
});

const outputSchema = z.object({
  question: z.enum(COMPARABLE_QUESTIONS),
  title: z.string(),
  year: z.number().int().nullable().describe("The year counted, or null for all time."),
  columns: z.array(z.string()).describe("The columns of each row, in order, in both designs."),
  key: z.array(z.string()).describe("The columns that match a row in one design to a row in the other."),
  normalized: z.array(rowSchema).describe("The answer from the normalized 3NF tables, which the server trusts."),
  flat: z.array(rowSchema).describe("The answer from the old flat spreadsheet, staging.flat_sales."),
  differences: z
    .array(
      z.object({
        key: z.string().describe("The row's key values, joined with ' | '."),
        normalized: rowSchema.nullable().describe("The row from the normalized tables, or null if only the spreadsheet has it."),
        flat: rowSchema.nullable().describe("The row from the spreadsheet, or null if only the normalized tables have it."),
        changed: z.array(z.string()).describe("The columns whose values differ. Empty when the row is missing on one side."),
      }),
    )
    .describe(`Rows that differ between the designs, up to ${MAX_DIFFERENCES}.`),
  differenceCount: z.number().int().describe("How many rows differ in all, even if not all are listed."),
  anomalies: z
    .array(
      z.object({
        kind: z.enum(anomalyKinds),
        explanation: z.string().describe("What is wrong with the spreadsheet, and how the normalized design avoids it."),
        examples: z.array(z.string()).describe(`Up to ${MAX_EXAMPLES} examples from the user's company's spreadsheet.`),
      }),
    )
    .describe("Problems found in the whole spreadsheet for this company, whatever the question or year."),
});

type Difference = z.infer<typeof outputSchema>["differences"][number];

export function registerCompareDesigns(server: McpServer, env: Env): void {
  registerTenantTool(
    server,
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Asks the same business question of two designs of the user's company's sales data, the old flat spreadsheet (staging.flat_sales) and the normalized 3NF tables, and reports where the answers differ and which anomalies in the spreadsheet cause it " +
        "(one customer with two cities, several products typed in one cell, a product and category that exist only through a single sale). " +
        "Use it when the user asks why the data was normalized, why the old spreadsheet gave a different or wrong answer (for example a customer in two cities), or what the redesign changed. " +
        `The questions it can compare: ${COMPARABLE_QUESTIONS.join(", ")}. ` +
        "For a plain sales answer use answer_business_question instead; it is faster and reads only the normalized tables.",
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
    async ({ question, year }, tenant) => {
      const q = QUESTIONS[question];
      const key = q.flat?.key ?? [];
      const forYear = year ?? null;

      return withStorage("compare_designs", "Try again in a moment.", () =>
        forTenant(env, tenant, async (db) => {
          if ((await flatRowCount(db, tenant.orgId)) === 0) {
            return toolError(
              "Your company has no copy of the old flat spreadsheet, so there is nothing to compare. The server's operator can copy the sample data into your company with `npm run neon:seed -- --org <company ID>`. You can still use answer_business_question and describe_schema.",
            );
          }

          // One connection, one question at a time: a pg Client runs queries in order anyway.
          const normalized = await runQuestion(db, question, "normalized", tenant.orgId, forYear, MAX_ROWS);
          const flat = await runQuestion(db, question, "flat", tenant.orgId, forYear, MAX_ROWS);
          const differences = diffRows(q.columns, key, normalized.rows, flat.rows);
          const anomalies = await findAnomalies(db, tenant.orgId);

          const period = forYear === null ? "all time" : String(forYear);
          const text = [
            `${q.title}, ${period}: the normalized tables return ${normalized.rows.length} rows and the flat spreadsheet ${flat.rows.length}; ${differences.length} ${differences.length === 1 ? "row differs" : "rows differ"}.`,
            ...differences.slice(0, 10).map(describeDifference),
            ...(differences.length > 10 ? [`…and ${differences.length - 10} more in structuredContent.`] : []),
            "Anomalies in your company's spreadsheet:",
            ...anomalies.map((a) => `- ${a.kind}: ${a.explanation}${a.examples.length ? ` Examples: ${a.examples.join("; ")}.` : ""}`),
          ].join("\n");

          return {
            content: [{ type: "text" as const, text }],
            structuredContent: {
              question,
              title: q.title,
              year: forYear,
              columns: q.columns,
              key,
              normalized: normalized.rows,
              flat: flat.rows,
              differences: differences.slice(0, MAX_DIFFERENCES),
              differenceCount: differences.length,
              anomalies,
            },
          };
        }),
      );
    },
  );
}

/**
 * Matches rows by their key columns and lists every row that differs: present
 * on one side only, or with a different value in any other column.
 */
export function diffRows(columns: string[], key: string[], normalized: Row[], flat: Row[]): Difference[] {
  const keyOf = (row: Row) => key.map((c) => String(row[c])).join(" | ");
  const flatByKey = new Map(flat.map((row) => [keyOf(row), row]));
  const valueColumns = columns.filter((c) => !key.includes(c));
  const differences: Difference[] = [];

  for (const row of normalized) {
    const k = keyOf(row);
    const other = flatByKey.get(k);
    flatByKey.delete(k);
    if (!other) {
      differences.push({ key: k, normalized: row, flat: null, changed: [] });
      continue;
    }
    const changed = valueColumns.filter((c) => row[c] !== other[c]);
    if (changed.length > 0) differences.push({ key: k, normalized: row, flat: other, changed });
  }
  // Whatever is left exists only in the spreadsheet.
  for (const [k, row] of flatByKey) differences.push({ key: k, normalized: null, flat: row, changed: [] });

  return differences;
}

function describeDifference(d: Difference): string {
  if (d.flat === null) return `- ${quoteValue(d.key)}: only in the normalized tables.`;
  if (d.normalized === null) return `- ${quoteValue(d.key)}: only in the flat spreadsheet.`;
  const { normalized, flat } = d;
  return `- ${quoteValue(d.key)}: ${d.changed.map((c) => `${c} ${cellValue(normalized[c])} (normalized) vs ${cellValue(flat[c])} (flat)`).join(", ")}.`;
}

/** A cell's value for the text: a name or label a person typed is quoted, a figure is not. */
function cellValue(value: unknown): string {
  return typeof value === "string" && !/^-?\d+(\.\d+)?$/.test(value) ? quoteValue(value) : String(value);
}
