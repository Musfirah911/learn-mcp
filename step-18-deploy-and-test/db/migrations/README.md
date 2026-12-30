# Neon (business database) migrations

These numbered SQL files build the **Neon Postgres** sales database. They are applied by `npm run neon:migrate` (see `db/migrate.ts`), and every test run applies them to its own fresh database.

- Name each file `NNNN_name.sql`, numbered with no gaps: `0001_staging_flat_sales.sql`, `0002_...`.
- Never edit or delete a file after it has run on any database. Add a new migration instead. The runner refuses to continue if an applied file has changed.
- Don't write `BEGIN` or `COMMIT`: the runner runs each file in its own transaction.

The other folder, `migrations/` at the step root, is Better Auth's **D1** sign-in schema, applied with `npm run db:migrate:local` / `db:migrate:remote`. Business tables never go there.
