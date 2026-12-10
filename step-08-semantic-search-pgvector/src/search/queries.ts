/**
 * The search queries behind search_sales_policy and find_products.
 *
 * Like src/sales/, every query is fixed here, takes only values as parameters
 * and runs inside forTenant, so row-level security applies. The explicit
 * `org_id = $1` stays as defence in depth. The company ($1) always comes from
 * the verified token, never from tool input.
 *
 * `<=>` is cosine distance (0 = same direction, smaller = closer), so
 * similarity is 1 - distance. Rows are matched only against vectors made by
 * the same model as the question (`embedding_model = $3`).
 */

import type { Db } from "../db/client";
import { toVectorLiteral } from "./vectors.ts";

export type PolicyHit = { document: string; title: string; line: number; text: string; similarity: number };
export type ProductHit = { name: string; price: number; description: string; similarity: number };

export async function nearestPassages(db: Db, orgId: string, vector: number[], model: string, limit: number): Promise<PolicyHit[]> {
  const { rows } = await db.query<PolicyHit>(
    `SELECT d.document_id AS document, d.title, p.line, p.content AS text,
            (1 - (p.embedding <=> $2::vector))::float8 AS similarity
     FROM public.policy_passages p
     JOIN public.policy_documents d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1 AND p.embedding_model = $3
     ORDER BY p.embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toVectorLiteral(vector), model, limit],
  );
  return rows;
}

export async function nearestProducts(db: Db, orgId: string, vector: number[], model: string, limit: number): Promise<ProductHit[]> {
  const { rows } = await db.query<{ name: string; price: string | number; description: string; similarity: number }>(
    `SELECT p.name, p.list_price AS price, p.description,
            (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
     FROM public.products p
     WHERE p.org_id = $1 AND p.description_embedding IS NOT NULL AND p.description_embedding_model = $3
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toVectorLiteral(vector), model, limit],
  );
  // numeric columns arrive as strings from node-postgres.
  return rows.map((r) => ({ ...r, price: Number(r.price) }));
}
