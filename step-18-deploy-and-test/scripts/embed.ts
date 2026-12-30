// Loads each company's sales policies and product descriptions, with their
// embeddings, into the database the company lives in.
//
//   npm run embed -- --shared-org <shared company ID> --enterprise-org <enterprise company ID>
//
// Find the IDs with npm run auth:companies:remote. It:
//   1. checks both companies against the tenants catalog (right tier, right database),
//   2. splits policies/shared and policies/enterprise into one passage per rule,
//      embeds them with bge-m3 (Workers AI REST API) and loads them for that company,
//   3. backfills product descriptions for every company from org_demo (matched by
//      product name) and embeds them.
// Running it again replaces the same documents and fills only what is missing.
//
// Only the product descriptions, in one database (for example to fill the vectors
// that companies created after the last run are missing):
//   node --env-file=.env --env-file=.env.prod scripts/embed.ts --products-only --db shared
//     --products-only   skip the policies (and so the company IDs and the catalog check)
//     --db <name>       backfill that one database only (shared, or an enterprise binding);
//                       only its owner string is needed
//     --dry-run         print what would be loaded and embedded, and write nothing
//                       (policies are still sent to Workers AI, which checks the token)
// A later --env-file wins, so .env.prod's owner strings replace .env's.
//
// Runs on your machine as each database's OWNER role (like neon:seed), with the
// company set per transaction. The Workers AI call needs two values in .env:
// WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID. The token is deliberately NOT
// named CLOUDFLARE_API_TOKEN, because Wrangler would pick that one up for deploys.

import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { splitPolicy } from "../src/search/split.ts";
import { BGE_M3_MODEL, checkVectors, toVectorLiteral } from "../src/search/vectors.ts";
import { DEMO_ORG_ID } from "../db/seed.ts";
import { SHARED, type TenantDatabase, allTenantDatabases, databaseFromArgs, describeDatabase } from "./tenant-databases.ts";

const argv = process.argv.slice(2);
const option = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const sharedOrg = option("shared-org");
const enterpriseOrg = option("enterprise-org");
const productsOnly = argv.includes("--products-only");
const dryRun = argv.includes("--dry-run");
const token = process.env.WORKERS_AI_API_TOKEN;
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;

if (argv.includes("--db") && !productsOnly) fail("--db only works with --products-only: the policies need every database.");
if (!productsOnly && (!sharedOrg || !enterpriseOrg)) {
  fail("Usage: npm run embed -- --shared-org <company ID> --enterprise-org <company ID>\n   or: node --env-file=.env --env-file=.env.prod scripts/embed.ts --products-only --db shared");
}
if (!token || !accountId) fail("Set WORKERS_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in .env (see .env.example).");
const { databases: allDatabases, missing } = allTenantDatabases();
// One database named with --db needs only its own owner string; the shared one is always needed
// (the demo company's descriptions are read from it).
const only = argv.includes("--db") ? databaseFromArgs(argv) : null;
if (!only && missing.length > 0) fail(`Missing in .env: ${missing.join(", ")}. This script must reach every tenant database.`);
const sharedDatabase = allDatabases.find((d) => d.name === SHARED);
if (!sharedDatabase) fail("NEON_MIGRATE_URL is not set. The demo company's product descriptions are read from the shared database.");
const databases = only ? [only] : allDatabases;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Workers AI over REST. Same model and same shape check as the Worker's embed(). */
async function embedRest(texts: string[]): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += 100) {
    const batch = texts.slice(start, start + 100);
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: batch }),
    });
    if (!response.ok) throw new Error(`Workers AI returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
    const body = (await response.json()) as { success?: boolean; result?: { data?: unknown } };
    if (body.success === false) throw new Error("Workers AI reported failure.");
    vectors.push(...checkVectors(body.result?.data, batch.length));
  }
  return vectors;
}

const setCompany = (client: pg.Client, orgId: string) => client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

async function connect(database: TenantDatabase): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: database.url, connectionTimeoutMillis: 15_000 });
  client.on("error", (error) => console.error(`Database connection error: ${String(error)}`));
  await client.connect();
  return client;
}

const sharedClient = await connect(sharedDatabase);
const opened: pg.Client[] = [sharedClient];

try {
  // 1. Which database does each company live in, according to the catalog?
  async function databaseOf(orgId: string, tier: "shared" | "enterprise"): Promise<TenantDatabase> {
    await sharedClient.query("BEGIN");
    try {
      await setCompany(sharedClient, orgId);
      const { rows } = await sharedClient.query<{ tier: string; db_binding: string | null }>(
        `SELECT tier, db_binding FROM public.tenants WHERE org_id = $1`, [orgId]);
      const row = rows[0];
      if (!row) throw new Error(`${orgId} is not in the tenants catalog. Run npm run tenants:set first.`);
      if (row.tier !== tier) throw new Error(`${orgId} is "${row.tier}" in the catalog, but you gave it as the ${tier} company.`);
      const name = tier === "shared" ? SHARED : row.db_binding;
      const database = allDatabases.find((d) => d.name === name);
      if (!database) throw new Error(`No owner connection string for ${name} in .env.`);
      return database;
    } finally {
      await sharedClient.query("ROLLBACK");
    }
  }
  // (--products-only skips the policies, so there is nothing to check or load here.)
  const targets = productsOnly
    ? []
    : [
        { orgId: sharedOrg!, folder: "shared", database: await databaseOf(sharedOrg!, "shared") },
        { orgId: enterpriseOrg!, folder: "enterprise", database: await databaseOf(enterpriseOrg!, "enterprise") },
      ];

  // 2. Policies: split, embed (outside any transaction), then load per company.
  for (const { orgId, folder, database } of targets) {
    const dir = join("policies", folder);
    const documents = readdirSync(dir).filter((f) => f.endsWith(".md")).sort().map((file) =>
      splitPolicy(basename(file, ".md"), readFileSync(join(dir, file), "utf8")));
    const texts = documents.flatMap((d) => d.passages.map((p) => p.content));
    const vectors = await embedRest(texts);

    if (dryRun) {
      console.log(`Dry run, nothing written. ${orgId} (${describeDatabase(database)}) would get: ${documents.map((d) => d.documentId).join(", ")} (${texts.length} passages)`);
      continue;
    }

    const client = database.name === SHARED ? sharedClient : await connect(database);
    if (client !== sharedClient) opened.push(client);
    await client.query("BEGIN");
    try {
      await setCompany(client, orgId);
      let next = 0;
      for (const doc of documents) {
        // Replace the whole document, so a removed rule doesn't linger.
        await client.query(`DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2`, [orgId, doc.documentId]);
        await client.query(`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES ($1, $2, $3)`, [orgId, doc.documentId, doc.title]);
        for (const passage of doc.passages) {
          await client.query(
            `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
             VALUES ($1, $2, $3, $4, $5::vector, $6)`,
            [orgId, doc.documentId, passage.line, passage.content, toVectorLiteral(vectors[next++]!), BGE_M3_MODEL]);
        }
      }
      await client.query("COMMIT");
      console.log(`${orgId} (${describeDatabase(database)}): ${documents.length} documents, ${texts.length} passages`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  // 3. Product descriptions: the demo company's, matched by product name.
  await sharedClient.query("BEGIN");
  await setCompany(sharedClient, DEMO_ORG_ID);
  const demo = await sharedClient.query<{ name: string; description: string }>(
    `SELECT name, description FROM public.products WHERE org_id = $1 AND description IS NOT NULL`, [DEMO_ORG_ID]);
  await sharedClient.query("ROLLBACK");
  const descriptionByName = new Map(demo.rows.map((r) => [r.name, r.description]));
  if (descriptionByName.size === 0) throw new Error("org_demo has no product descriptions. Run npm run neon:migrate:all first.");

  for (const database of databases) {
    console.log(`${dryRun ? "Dry run, nothing will be written. " : ""}Products in ${describeDatabase(database)}`);
    const client = database.name === SHARED ? sharedClient : await connect(database);
    if (client !== sharedClient) opened.push(client);
    // Listing every company's id needs the owner's BYPASSRLS, as in tenants:list.
    // The writes below set one company per transaction.
    const { rows: companies } = await client.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM public.products ORDER BY org_id`);
    for (const { org_id: orgId } of companies) {
      await client.query("BEGIN");
      try {
        await setCompany(client, orgId);
        const { rows: products } = await client.query<{ product_id: number; name: string; description: string | null; description_embedding_model: string | null }>(
          `SELECT product_id, name, description, description_embedding_model FROM public.products WHERE org_id = $1`, [orgId]);
        // Fill a missing description from the demo company, then embed every
        // product whose vector is missing or came from another model.
        const work = products
          .map((p) => ({ ...p, description: p.description ?? descriptionByName.get(p.name) ?? null }))
          .filter((p) => p.description !== null && p.description_embedding_model !== BGE_M3_MODEL);
        if (work.length > 0 && !dryRun) {
          const vectors = await embedRest(work.map((p) => p.description!));
          for (const [i, p] of work.entries()) {
            await client.query(
              `UPDATE public.products SET description = $3, description_embedding = $4::vector, description_embedding_model = $5
               WHERE org_id = $1 AND product_id = $2`,
              [orgId, p.product_id, p.description, toVectorLiteral(vectors[i]!), BGE_M3_MODEL]);
          }
        }
        await client.query("COMMIT");
        console.log(`${orgId} (${database.name}): ${work.length} product descriptions ${dryRun ? "would be embedded" : "embedded"}`);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await Promise.all(opened.map((c) => c.end().catch(() => {})));
}
