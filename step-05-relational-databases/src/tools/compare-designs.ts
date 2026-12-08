import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { requireIdentity } from "../auth/identity";
import { type Db, withDb } from "../db/client";
import { COMPARABLE_QUESTIONS, QUESTIONS, type Row, runQuestion } from "../sales/questions";
import { toolError, withStorage } from "./errors";
import { rowSchema, yearSchema } from "./sales-inputs";

/** Both designs return every row up to this cap, so the whole answer is compared. */
const MAX_ROWS = 60;
/** Enough differences to make the point without flooding the model's context. */
const MAX_DIFFERENCES = 20;
/** Examples per anomaly. */
const MAX_EXAMPLES = 5;

const inputSchema = z.object({
  question: z
    .enum(COMPARABLE_QUESTIONS)
    .describe("Which business question to ask both designs. Only these six can be asked of the old spreadsheet."),
  year: yearSchema,
});

const anomalyKinds = ["update", "first_normal_form", "delete", "insert"] as const;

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
type Anomaly = z.infer<typeof outputSchema>["anomalies"][number];

export function registerCompareDesigns(server: McpServer, env: Env): void {
  server.registerTool(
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
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, year }, ctx) => {
      const { orgId } = requireIdentity(ctx);
      const q = QUESTIONS[question];
      const key = q.flat?.key ?? [];
      const forYear = year ?? null;

      return withStorage("compare_designs", "Try again in a moment.", () =>
        withDb(env, async (db) => {
          const { rows: flatCount } = await db.query<{ rows: number }>(
            `SELECT count(*)::int AS rows FROM staging.flat_sales WHERE org_id = $1`,
            [orgId],
          );
          if ((flatCount[0]?.rows ?? 0) === 0) {
            return toolError(
              "Your company has no copy of the old flat spreadsheet, so there is nothing to compare. The server's operator can copy the sample data into your company with `npm run neon:seed -- --org <company ID>`. You can still use answer_business_question and describe_schema.",
            );
          }

          // One connection, one question at a time: a pg Client runs queries in order anyway.
          const normalized = await runQuestion(db, question, "normalized", orgId, forYear, MAX_ROWS);
          const flat = await runQuestion(db, question, "flat", orgId, forYear, MAX_ROWS);
          const differences = diffRows(q.columns, key, normalized.rows, flat.rows);
          const anomalies = await findAnomalies(db, orgId);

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
  if (d.flat === null) return `- ${d.key}: only in the normalized tables.`;
  if (d.normalized === null) return `- ${d.key}: only in the flat spreadsheet.`;
  const { normalized, flat } = d;
  return `- ${d.key}: ${d.changed.map((c) => `${c} ${normalized[c]} (normalized) vs ${flat[c]} (flat)`).join(", ")}.`;
}

/**
 * Looks for the spreadsheet's anomalies in the caller's company's rows, with
 * fixed queries. Each explanation says how the 3NF design avoids it.
 */
async function findAnomalies(db: Db, orgId: string): Promise<Anomaly[]> {
  const anomalies: Anomaly[] = [];

  // Update anomaly: a customer's city is typed on every row, and a change
  // that missed some rows leaves the customer in two cities at once.
  const cities = await db.query<{ customer: string; cities: string; rows: number }>(
    `SELECT customer_name AS customer,
            string_agg(DISTINCT customer_city, ' and ' ORDER BY customer_city) AS cities,
            count(*)::int AS rows
     FROM staging.flat_sales
     WHERE org_id = $1
     GROUP BY customer_email, customer_name
     HAVING count(DISTINCT customer_city) > 1
     ORDER BY customer_name
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (cities.rows.length > 0) {
    anomalies.push({
      kind: "update",
      explanation:
        "The spreadsheet repeats each customer's city on every row, so a move must change every row, and a change that missed some left the customer in two cities. The normalized design stores the city once, in customers.",
      examples: cities.rows.map((r) => `${r.customer} appears in ${r.cities} across ${r.rows} rows`),
    });
  }

  // 1NF: several products in one cell, with the price and quantity left empty.
  const multi = await db.query<{ order_no: string; product_name: string; total: number }>(
    `SELECT order_no, product_name, count(*) OVER ()::int AS total
     FROM staging.flat_sales
     WHERE org_id = $1 AND product_name LIKE '%;%'
     ORDER BY row_no
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (multi.rows.length > 0) {
    anomalies.push({
      kind: "first_normal_form",
      explanation: `${multi.rows[0]?.total} rows list several products in one cell, with unit_price and quantity empty, so those products' units are missing from any count and the cell is counted as a product of its own. The normalized design has one order_items row per product.`,
      examples: multi.rows.map((r) => `${r.order_no}: "${r.product_name}"`),
    });
  }

  // Delete anomaly: a product (and maybe its category) recorded only by one
  // order disappears from the spreadsheet if that order is deleted.
  const single = await db.query<{ product: string; category: string; order_no: string; only_in_category: boolean }>(
    `SELECT f.product_name AS product, f.category, min(f.order_no) AS order_no,
            NOT EXISTS (SELECT 1 FROM staging.flat_sales g
                        WHERE g.org_id = f.org_id AND g.category = f.category
                          AND g.product_name <> f.product_name) AS only_in_category
     FROM staging.flat_sales f
     WHERE f.org_id = $1 AND f.product_name NOT LIKE '%;%'
     GROUP BY f.org_id, f.product_name, f.category
     HAVING count(DISTINCT f.order_no) = 1
     ORDER BY f.product_name
     LIMIT ${MAX_EXAMPLES}`,
    [orgId],
  );
  if (single.rows.length > 0) {
    anomalies.push({
      kind: "delete",
      explanation:
        "Some products are recorded only by a single order, so deleting that order would delete the product, its price and possibly its category from the spreadsheet. The normalized design keeps products and categories in their own tables.",
      examples: single.rows.map(
        (r) => `${r.product} exists only through ${r.order_no}${r.only_in_category ? `, and so does its category ${r.category}` : ""}`,
      ),
    });
  }

  // Insert anomaly: structural, so there is no row to point at. It is always true of the design.
  anomalies.push({
    kind: "insert",
    explanation:
      "The spreadsheet has no product or customer list of its own, so a new product or customer can't be recorded until they appear in a sale. The normalized design can add either with no order (see products_never_sold in answer_business_question).",
    examples: [],
  });

  return anomalies;
}
