-- When a pull request that was closed WITHOUT merging was last reopened (Bug MOTIR-13530).
-- A merge of another pull request of the same card is being held for this one only while
-- it is OPEN, and neither `created_at` nor the delivery link's time moves on a reopen, so
-- nothing on the row said since when it has been open. NULL on every row that was never
-- reopened, which reads as "open since it was linked". Expand-only: one new nullable
-- column. It drops, renames and rewrites nothing, so the release before it keeps reading
-- and writing the table. No GRANT: the app role's table privileges cover columns added
-- later. No policy change: the column carries no tenancy.

-- AlterTable
ALTER TABLE "github_pull_request" ADD COLUMN "reopened_at" TIMESTAMP(3);
