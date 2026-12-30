-- The GitHub deployment a building preview's `in_progress` was posted on (MOTIR-13778), so a
-- first post that failed is told apart from one that worked.
-- Expand-only: a nullable column, no default and no backfill. A preview building while this
-- deploys may be told `in_progress` a second time, which changes nothing on GitHub.

-- AlterTable
ALTER TABLE "preview_deployment" ADD COLUMN     "announced_deployment_id" TEXT;
