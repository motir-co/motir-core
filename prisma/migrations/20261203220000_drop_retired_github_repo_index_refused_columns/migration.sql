-- MOTIR-12510 — drop the retired `github_repo.index_refused_size_bytes`,
-- `index_refused_cap_bytes` and `index_refused_at` columns, the last release of
-- their removal (docs/decisions/delivery-reader-migration.md §6a).
--
-- 1. MOTIR-12509 removed motir-codegraph's `repository_too_large` refusal and,
--    in motir-core, every reader and writer of the three columns, marked the
--    three Prisma fields `@ignore` so the generated client stopped selecting
--    them, and cleared their values
--    (20261202010000_clear_retired_index_size_refusal), keeping the columns for
--    the build still serving during that rollout.
-- 2. That release reached every machine: motir-core #4478 (6a2520b8) finished
--    `AWS deploy` (run started 20:36:30Z, completed successfully 20:59:27Z on
--    2026-12-03), which rolls web, worker and relay and records the digest only
--    once every service completed. AWS is the only release lane since the Fly
--    deploy job was deleted (MOTIR-10935), so nothing serving selects these
--    columns.
-- 3. This release drops them.
--
-- @client-stopped-selecting: MOTIR-12509
--
-- `IF EXISTS` keeps it idempotent against a database a repair already cleaned.
ALTER TABLE "github_repo" DROP COLUMN IF EXISTS "index_refused_size_bytes";

ALTER TABLE "github_repo" DROP COLUMN IF EXISTS "index_refused_cap_bytes";

ALTER TABLE "github_repo" DROP COLUMN IF EXISTS "index_refused_at";
