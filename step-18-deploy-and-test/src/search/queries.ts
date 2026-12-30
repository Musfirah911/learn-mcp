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

/**
 * Replaces one policy document for the company: deletes the old version (its
 * passages go with it, ON DELETE CASCADE) and inserts the new one. Call it
 * inside one forTenant transaction so a failure leaves the old version intact.
 * Returns how many passages the document had before.
 */
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  documentId: string,
  title: string,
  passages: { line: number; content: string; vector: number[] }[],
  model: string,
): Promise<number> {
  const old = await db.query(`DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`, [orgId, documentId]);
  await db.query(`DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2`, [orgId, documentId]);
  await db.query(`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)`, [orgId, documentId, title]);
  for (const p of passages) {
    await db.query(
      `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       VALUES ($1, $2, $3, $4, $5::vector, $6)`,
      [orgId, documentId, p.line, p.content, toVectorLiteral(p.vector), model],
    );
  }
  return old.rowCount ?? 0;
}
