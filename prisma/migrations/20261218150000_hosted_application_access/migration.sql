-- MOTIR-12966: WHO MAY OPEN a hosted application — `members_only` or `public`.
-- The host contract answered `members_only_application` for every application
-- because no column held the setting; this is the column. Every existing row is
-- backfilled to `members_only` by the default, in the same statement: the access
-- the contract already gave it, so nothing becomes reachable by the migration.
--
-- ADDITIVE: an enum and a NOT NULL column whose default fills the existing rows.
-- The table's RLS policy (`hosted_application_workspace_or_system`) covers the
-- new column; no policy changes.

-- CreateEnum
CREATE TYPE "hosted_application_access" AS ENUM ('members_only', 'public');

-- AlterTable
ALTER TABLE "hosted_application"
  ADD COLUMN "access" "hosted_application_access" NOT NULL DEFAULT 'members_only';
