// Gives stockroom_connector, the Worker's least-privilege role, a new password
// on one Neon branch, and prints the connection string the Worker should use.
//
//   npm run neon:connector
//
// It changes the branch in NEON_MIGRATE_URL (from .env), connecting as that
// branch's owner. Run it yourself, once per branch:
//   - step-13-dev: paste the printed string into .env as
//     CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE, for `npm run dev`.
//   - step-11 (the live branch step 17 reads): pass it to `npx cf hyperdrive create ... --connection-string=`
//     (or `hyperdrive update`), for the deployed Worker.
// Roles and passwords belong to a Neon branch, so each branch needs its own run.
// Running it again sets a new password: update wherever the old one was used.
//
// The role itself is made by migration 0006, in SQL, so it never joins
// neon_superuser and never gets BYPASSRLS. Run `npm run neon:migrate` first.
//
// The password is printed once and stored nowhere else. Don't paste it into a
// chat (with Claude or anyone); paste it straight into .env or the command.

import { randomBytes } from "node:crypto";
import pg from "pg";
import { databaseFromArgs, describeDatabase } from "./tenant-databases.ts";

const ROLE = "stockroom_connector";

// The shared database by default; `-- --db HYPERDRIVE_ENTERPRISE_1` for a
// dedicated one in another Neon project. (A second database in the same
// branch shares this branch's roles, so it needs no run of its own.)
const database = databaseFromArgs();
const url = database.url;
console.log(`Neon database: ${describeDatabase(database)}`);

const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
client.on("error", (error) => console.error(`Database connection error: ${String(error)}`));

try {
  await client.connect();

  const { rows } = await client.query<{ rolbypassrls: boolean }>(
    `SELECT rolbypassrls FROM pg_roles WHERE rolname = $1`,
    [ROLE],
  );
  if (!rows[0]) throw new Error(`This branch has no ${ROLE} role yet. Run npm run neon:migrate first.`);
  if (rows[0].rolbypassrls) throw new Error(`${ROLE} has BYPASSRLS on this branch, so row-level security wouldn't apply. Run npm run neon:migrate, which removes it.`);

  // 32 random bytes, well above Neon's 60-bit minimum. base64url has only
  // letters, digits, - and _, so it needs no escaping in a URL.
  const password = randomBytes(32).toString("base64url");
  // ALTER ROLE can't take a $1 parameter, so the literal is escaped by the driver.
  await client.query(`ALTER ROLE ${ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);

  // The same host as the owner's string, but direct (no -pooler): Hyperdrive is
  // the pooler, so it should talk to Postgres itself.
  const connector = new URL(url);
  connector.username = ROLE;
  connector.password = password;
  connector.hostname = connector.hostname.replace("-pooler.", ".");
  connector.searchParams.set("sslmode", "require");
  connector.searchParams.delete("channel_binding");

  console.log(`\nNew password set for ${ROLE} on this branch. Its connection string (shown once):\n`);
  console.log(connector.toString());
  console.log("\nPaste it into .env or `cf hyperdrive create/update`, not into a chat.");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
