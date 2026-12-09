// Loaded only by Better Auth's CLI (`npm run auth:generate`), never by the Worker.
// It builds the same Better Auth config as the Worker, with the same plugins, so
// the CLI can work out which tables they need. Instead of D1 it gets an empty
// in-memory SQLite database (Node's built-in node:sqlite), so the generated SQL
// creates every table from scratch. D1 is SQLite, so the same SQL applies there.
// The values below are placeholders, not secrets: nothing is signed or stored.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth/auth";

export const auth = createAuth(
  {
    BETTER_AUTH_SECRET: "schema-generation-only-not-a-real-secret",
    BETTER_AUTH_URL: "http://localhost:8787",
    CIMD_ALLOWED_HOSTS: "",
  },
  new DatabaseSync(":memory:"),
);
