// Creates the two Hyperdrive configs for step 10, with query caching off.
//
//   $env:NEON_MIGRATE_URL = "<owner string for the step-10 branch>"
//   node make-hyperdrive.mjs
//
// It does not read .env. It runs scripts/neon-connector.ts once (the same
// script as `npm run neon:connector`, started with node so that .env is not
// loaded) to set a new password for stockroom_connector, then creates:
//   learn-mcp-step-10             database neondb
//   learn-mcp-step-10-enterprise-1 database stockroom_enterprise_1 (same host and role)
//
// Child processes are started without a shell, and the JSON body is passed as
// one argument, so PowerShell can't strip its quotes. Only the two config IDs
// are printed, never a connection string.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (!process.env.NEON_MIGRATE_URL) {
  console.error("NEON_MIGRATE_URL is not set in this terminal.");
  process.exit(1);
}

// 1. One run of the connector script. Its output holds the connection string,
// so it is captured here and never echoed.
const connector = spawnSync(process.execPath, ["scripts/neon-connector.ts"], {
  env: process.env,
  encoding: "utf8",
});
if (connector.status !== 0) {
  // The connector prints the string only on success, so this is safe to show.
  console.error(`neon-connector failed:\n${connector.stderr || connector.stdout}`);
  process.exit(1);
}
const line = connector.stdout.split(/\r?\n/).find((l) => /^postgres(ql)?:\/\//.test(l.trim()));
if (!line) {
  console.error("Could not find a connection string in the connector output.");
  process.exit(1);
}
const source = new URL(line.trim());

// 2. Run cf through node (no shell, no .cmd wrapper). The package blocks
// require.resolve through its "exports", so read the bin path from its package.json.
const cfDir = join(dirname(fileURLToPath(import.meta.url)), "node_modules", "cf");
const cfPackage = JSON.parse(readFileSync(join(cfDir, "package.json"), "utf8"));
const cfBin = join(cfDir, typeof cfPackage.bin === "string" ? cfPackage.bin : cfPackage.bin.cf);

function createConfig(name, database) {
  const body = {
    name,
    origin: {
      scheme: "postgres",
      host: source.hostname,
      port: Number(source.port || 5432),
      database,
      user: decodeURIComponent(source.username),
      password: decodeURIComponent(source.password),
    },
    caching: { disabled: true },
  };
  const result = spawnSync(process.execPath, [cfBin, "hyperdrive", "create", "--body", JSON.stringify(body)], {
    encoding: "utf8",
  });
  // Never print anything that could carry the password.
  const scrub = (text) => text.split(body.origin.password).join("***");
  if (result.status !== 0) {
    console.error(`Creating ${name} failed:\n${scrub(result.stderr || result.stdout)}`);
    process.exit(1);
  }
  const match = result.stdout.match(/"id"\s*:\s*"([0-9a-f]{32})"/);
  if (!match) {
    console.error(`Created ${name}, but could not read its ID. Run: npx cf hyperdrive list`);
    process.exit(1);
  }
  return match[1];
}

const sharedId = createConfig("learn-mcp-step-10", "neondb");
const enterpriseId = createConfig("learn-mcp-step-10-enterprise-1", "stockroom_enterprise_1");

console.log(`HYPERDRIVE                learn-mcp-step-10               ${sharedId}`);
console.log(`HYPERDRIVE_ENTERPRISE_1   learn-mcp-step-10-enterprise-1  ${enterpriseId}`);
