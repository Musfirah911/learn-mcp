-- Run once, as the superuser, on a throwaway local Postgres before `npm test` with TEST_POSTGRES_URL set
-- (.github/workflows/ci.yml does). Never run it on a real database. Pass the owner's password with
-- psql -v owner_password=...
--
-- It recreates what the migrations and tests expect from Neon. The app's own role, stockroom_connector, is
-- not made here: migration 0006 makes it, run by the owner, as on Neon.

CREATE ROLE neon_superuser NOLOGIN;
-- Neon's owner: no superuser, may create roles and databases, and bypasses row-level security.
CREATE ROLE neondb_owner LOGIN PASSWORD :'owner_password' NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS;
GRANT neon_superuser TO neondb_owner;

-- New databases are copied from template1, so both test databases get pgvector. The owner couldn't
-- install it itself, and migration 0010's CREATE EXTENSION IF NOT EXISTS then finds it there.
\connect template1
CREATE EXTENSION vector;
