// Copies the demo company's sample sales into your own company, so your
// signed-in account sees them.
//
//   npm run neon:seed -- --org <your company ID>
//
// Find your company ID after signing in to the server once:
//   npm run auth:companies:local    (signed in through `npm run dev`)
//   npm run auth:companies:remote   (signed in to the deployed Worker)
//
// It writes to NEON_MIGRATE_URL from .env, the same branch the migrations use.
// Running it again for the same company changes nothing.

import pg from "pg";
import { copyDemoCompany } from "../db/seed.ts";
import { databaseFromArgs, describeDatabase } from "./tenant-databases.ts";

const flag = process.argv.indexOf("--org");
const orgId = flag >= 0 ? process.argv[flag + 1] : undefined;
if (!orgId) {
  console.error("Usage: npm run neon:seed -- --org <your company ID>");
  console.error("List companies with npm run auth:companies:local (or :remote).");
  process.exit(1);
}

// Seed into the database the company is routed to: the shared one by default,
// or `--db HYPERDRIVE_ENTERPRISE_1` for an enterprise company.
const database = databaseFromArgs();
const url = database.url;
console.log(`Neon database: ${describeDatabase(database)}`);

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error(`Database connection error: ${String(error)}`));

try {
  await client.connect();
  const result = await copyDemoCompany(client, orgId);
  if (result.copied) {
    console.log(`Copied the demo sales into company ${orgId}:`);
    for (const [table, count] of Object.entries(result.counts)) console.log(`  ${table}: ${count}`);
  } else {
    console.log(result.reason);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
